import { AxiosInstance } from "axios";
import JWT, { JwtPayload } from "jsonwebtoken";
import toPem from "rsa-pem-from-mod-exp";
import { v4 } from "uuid";
import { intervalToDuration, subDays } from "date-fns";
import { CR_ERRORCODES, EntityType } from "./enums";
import { ICache } from "./cache";
import { Logger } from "pino";

import Config from "./config";
import { createHash } from "crypto";
import { HttpStatusCode } from "axios";
import { is } from "date-fns/locale";
import { request } from "http";
import { date } from "typescript-json-decoder";

interface IIOPOptions {
  issuerJwksUrl?: string;
  issuer?: string;
  audience?: string;
}
interface ICentralRegistry {
  url: string;
  clientId: string;
  httpClient: AxiosInstance;
  cache: ICache;
  tokenUrl: string;
  username: string;
  password: string;
  logger: Logger;
  hardResetSecret?: boolean;
  secret?: string;
  iop?: IIOPOptions;
}

const key = `S25--CR--TOKEN--KEY--1000-${Config.clientId}`;
const publicCacheKey = "S25--CR--PUBLIC--KEY--1001";
const secretCacheKey = `S25--CR--SECRET--KEY--1003-${Config.clientId}`;
const tokenLockKey = `S25--CR--TOKEN--LOCK--1002-${Config.clientId}`;
const TOKEN_RETRY_INTERVAL_MS = 10 * 1000;
const IOP_JWKS_TTL_MS = 3600 * 1000;
const IOP_JWKS_REFETCH_MS = 60 * 1000;

export type IopApiKeyResult =
  | { isVerified: true; senderId: string; payload: JwtPayload }
  | { isVerified: false; reason: "invalid" | "unavailable"; message: string };

export function isIopToken(payload: Record<string, any> = {}): boolean {
  return payload.token_use === "iop";
}

function tokenCacheTtl(expiresIn: number) {
  const ttl = expiresIn > 7200 ? expiresIn - 3600 : expiresIn / 2;
  return Math.max(Math.floor(ttl), 1);
}

class CentralRegistry {
  private readonly _baseUrl: string;
  private readonly _clientId: string;
  private readonly _httpClient: AxiosInstance;
  private readonly _cache: ICache;
  private readonly _tokenUrl: string;
  private readonly _username: string;
  private readonly _password: string;
  private readonly _hardResetSecret: boolean = false;
  private readonly _logger: Logger;
  private readonly _secret?: string;
  private readonly _iop?: IIOPOptions;
  // track in flight requets
  private _pendingTokenRequest: Promise<any> | null = null;
  private _tokenFailure?: { at: number; result: any };
  private _lastToken?: { expiresAt: number; result: any };

  private _iopJwks?: { keys: Record<string, any>[]; fetchedAt: number };
  private _iopJwksAttemptAt = -Infinity;
  private _iopJwksRequest?: Promise<Record<string, any>[]> | undefined;

  constructor(opts: ICentralRegistry) {
    this._baseUrl = opts.url;
    this._clientId = opts.clientId;
    this._httpClient = opts.httpClient;
    this._cache = opts.cache;
    this._tokenUrl = opts.tokenUrl;
    this._username = opts.username;
    this._password = opts.password;
    this._logger = opts.logger;
    this._hardResetSecret = opts.hardResetSecret ?? false;
    this._secret = opts.secret;
    this._iop = opts.iop ?? {};
  }

  private async _generateUserAuthToken() {
    this._logger.debug({
      message: "Generating Admin token for processing",
    });
    const url = `${this._tokenUrl}/iam/v1/user/token/generate`;
    const res = await this._httpClient.request({
      url,
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
      },
      data: new URLSearchParams({
        username: this._username,
        password: this._password,
      }),
    });

    this._logger.debug({
      message: "Admin Token generation was successful",
    });

    return res.data.accessToken;
  }

  private async _resetSecret() {
    this._logger.debug({
      message: "Resetting secret",
    });

    const Authorization = await this._generateUserAuthToken();
    const url = `${this._tokenUrl}/iam/v1/entity/secret/reset`;
    try {
      const res = await this._httpClient.request({
        url,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization,
        },
        data: JSON.stringify({
          ver: "1.0.0",
          timestamp: new Date().toISOString(),
          txnId: v4(),
          entityId: this._clientId,
        }),
      });

      this._logger.debug({
        message: "Secret Reset successful",
      });

      return res.data.secret;
    } catch (err: any) {
      this._logger.debug({
        message: "error received while generating token",
        status: err?.response?.status ?? 0,
        error: err?.response?.data ?? err,
      });
      throw err;
    }
  }

  private async _getSecret() {
    this._logger.debug({
      message: "Get current secret",
    });
    if (this._hardResetSecret == true) {
      this._logger.debug({
        message: "Hard resetting secret",
      });
      const secret = await this._resetSecret();
      await this._cache.set(secretCacheKey, secret, 86400); // set for 1 day
    }

    let secret = this._secret ?? (await this._cache.get(secretCacheKey));

    if (!secret) {
      this._logger.debug({
        message: "Reading Secret",
      });
      const Authorization = await this._generateUserAuthToken();
      const url = `${this._tokenUrl}/iam/v1/entity/secret/read`;
      const res = await this._httpClient.request({
        url,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization,
        },
        data: JSON.stringify({
          ver: "1.0.0",
          timestamp: new Date().toISOString(),
          txnId: v4(),
          entityId: this._clientId,
        }),
      });

      const secretExpiry = new Date(res.data.expiresOn);

      secret = res.data.secret;

      const { days = 0 } = intervalToDuration({
        start: new Date(),
        end: secretExpiry,
      });

      this._logger.debug({
        mssage: `Secret will expire in ${days}`,
      });

      if ((days > 0 && days < 5) || days < 0) {
        this._logger.debug({
          message: "Secret Expired, Reset Secret",
        });
        secret = await this._resetSecret();
      }
      await this._cache.set(
        secretCacheKey,
        secret,
        Math.max((days - 5) * 86400, 3600),
      ); // set for remaining days
    }

    this._logger.debug({
      message: "Secret Read and returning",
    });

    return secret;
  }

  private async _generateToken(retryAuth = true): Promise<Record<string, any>> {
    try {
      this._logger.debug({
        message: "Generating Entity Token",
      });
      const secret = await this._getSecret();
      const url = `${this._tokenUrl}/iam/v1/entity/token/generate`;
      const res = await this._httpClient.request({
        url,
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
        },
        data: new URLSearchParams({
          id: this._clientId,
          secret,
        }),
      });

      this._logger.debug({
        message: "Returning entity token",
      });
      return {
        status: res.status,
        data: res.data,
      };
    } catch (err: any) {
      const status = err?.response?.status ?? 0;
      if (
        status === HttpStatusCode.Unauthorized ||
        status === HttpStatusCode.Forbidden
      ) {
        await this._cache.remove(key);
        if (!this._secret) {
          await this._cache.remove(secretCacheKey);
          if (retryAuth) {
            return this._generateToken(false);
          }
        }
      }

      this._logger.debug({
        message: "error received while generating token",
        status: err?.response?.status ?? 0,
        error: err?.response?.data ?? err,
      });
      const error = err?.response?.data ?? err;
      const errorCode = this._secret
        ? CR_ERRORCODES.MANUAL_SECRECT_REJECTED
        : undefined;
      return Promise.reject({
        status: err?.response?.status,
        response: err?.response,
        errorCode,
        message: errorCode
          ? "CR_SECRET WAS REJECTED. Update with curent secret and re-initialise the client"
          : undefined,
        error,
      });
    }
  }

  private async _getEntityInfo(type: string, id: string = "") {
    try {
      let url = `${this._baseUrl}/entityInfo/${type}`;
      if (id) {
        url = `${url}/${id}`;
      }
      const { data } = await this.getToken();
      const res = await this._httpClient.request({
        url,
        method: "GET",
        headers: {
          authorization: `Bearer ${data.token}`,
          "Content-Type": "application/json",
        },
      });

      return {
        status: res.status,
        data: res.data,
      };
    } catch (err: any) {
      this._logger.debug({
        message: "Error in fetching the entity",
      });
      return {
        status: err?.response?.status,
        error: err?.response?.data ?? err,
      };
    }
  }

  private async _getPublicKey(iss: string, keyId: string) {
    this._logger.debug({
      message: "Fetch CR Public key for verification",
    });
    const issKey = createHash("sha256").update(iss).digest("hex");
    try {
      const data = await this._cache.get(
        `${publicCacheKey}-${keyId}-${issKey}`,
      );
      if (data) {
        this._logger.debug({
          message: "Public Key: Returning from cache",
        });
        return JSON.parse(data);
      }
      const url = `${iss}/protocol/openid-connect/certs`;
      const res = await this._httpClient.request({
        url,
        method: "GET",
      });

      const key = res.data.keys.find(
        (item: Record<string, any>) => item.kid === keyId,
      );

      if (!key) {
        return Promise.reject({
          status: 401,
          error: "wrong key",
        });
      }

      const resData = {
        status: res.status,
        data: toPem(key.n, key.e),
      };

      await this._cache.set(
        `${publicCacheKey}-${keyId}-${issKey}`,
        JSON.stringify(resData),
      );
      return resData;
    } catch (err: any) {
      this._logger.error({
        message: "Issue in fetching the public key",
        status: err?.response?.status,
        error: err?.response?.data ?? err,
      });
      return Promise.reject({
        status: err?.response?.status,
        error: err?.response?.data,
      });
    }
  }

  private _unexpiredToken() {
    const last = this._lastToken;
    return last && Date.now() < last.expiresAt ? last.result : undefined;
  }

  private _iopJwksUrl() {
    const { issuer, issuerJwksUrl } = this._iop as any;

    return (issuer &&
      (issuerJwksUrl ?? `${issuer}/protocol/openid-connect/certs`)) as string;
  }

  private async _fetchIopJwks(url: string) {
    const startTime = Date.now();
    this._iopJwksAttemptAt = startTime;
    try {
      const res = await this._httpClient.request({ url, method: "GET" });
      if (!Array.isArray(res.data?.keys)) {
        return {
          errorCode: HttpStatusCode.PreconditionFailed,
          message: "JWKS response has no error keys",
        };
      }
      this._iopJwks = { keys: res.data.keys, fetchedAt: Date.now() };
    } catch (err: any) {
      const status = err?.response?.status ?? 0;
      this._logger.error({
        message: "Issue in fetching the IOP Issuer Keys",
        status,
        error: err?.message,
      });
    }

    return this._iopJwks?.keys;
  }

  private async _getIopJwks(kid?: string) {
    const url = this._iopJwksUrl();
    if (!url) return;
    const cached = this._iopJwks;
    const now = Date.now();
    const fresh = cached && now - cached.fetchedAt < IOP_JWKS_TTL_MS;
    const hasKid = kid === undefined || cached?.keys.some((k) => k.kid === kid);
    if (fresh && hasKid) return cached.keys;
    if (now - this._iopJwksAttemptAt < IOP_JWKS_REFETCH_MS) {
      return cached?.keys;
    }
    this._iopJwksRequest ??= this._fetchIopJwks(url).finally(() => {
      this._iopJwksRequest = undefined;
    }) as any;

    return this._iopJwksRequest;
  }

  public async getToken() {
    let requested = false;
    try {
      const data = await this._cache.get(key);
      if (data) {
        return JSON.parse(data);
      }

      // if request is in flight then dont make a new request
      if (this._pendingTokenRequest) {
        return await this._pendingTokenRequest;
      }

      // return the recent failure as is to avoid hammering the service
      if (
        this._tokenFailure &&
        Date.now() - this._tokenFailure.at < TOKEN_RETRY_INTERVAL_MS
      ) {
        return this._unexpiredToken() ?? this._tokenFailure.result;
      }

      // take distributed lock if Redis cache is available
      let acquiredLock = false;
      if ((this._cache as any).setNX) {
        acquiredLock = await (this._cache as any).setNX(
          tokenLockKey,
          "genertaing",
          20,
        );
      } else {
        acquiredLock = true;
      }

      if (acquiredLock) {
        requested = true;
        this._pendingTokenRequest = this._generateToken();

        try {
          const res = await this._pendingTokenRequest;
          const resData = {
            status: res.status,
            data: {
              token: res.data.accessToken,
              expiry: res.data.expiresIn,
            },
          };
          await this._cache.set(
            key,
            JSON.stringify(resData),
            tokenCacheTtl(res.data.expiresIn ?? 86400),
          );
          this._tokenFailure = undefined;
          this._lastToken = {
            expiresAt: Date.now() + (res.data.expiresIn ?? 86400) * 1000,
            result: resData,
          };
          return resData;
        } finally {
          this._pendingTokenRequest = null;
          await this._cache.remove(tokenLockKey);
        }
      } else {
        // return 429 as lock still holds
        return {
          status: HttpStatusCode.TooManyRequests,
          erorrCode: CR_ERRORCODES.TOKEN_GENERATION_IN_PROGRESS,
          error: "Token Generation in progress",
          message: "Another instance is generating token. Retry with backoff",
          retryAfter: 1,
        };
      }
    } catch (err: any) {
      const status = err?.response?.status ?? 0;

      if (
        status === HttpStatusCode.Unauthorized ||
        status === HttpStatusCode.Forbidden
      ) {
        await this._cache.remove(key);
        if (!this._secret) {
          await this._cache.remove(secretCacheKey);
        }
      }
      const isManualRejection =
        Boolean(this._secret) &&
        (status === HttpStatusCode.Unauthorized ||
          status === HttpStatusCode.Forbidden);
      const errorCode = isManualRejection
        ? CR_ERRORCODES.MANUAL_SECRECT_REJECTED
        : err?.errorCode;
      this._logger.error({
        message: "Issue in getting the token",
        status,
        errorCode,
        error: err ?? err?.response,
      });
      const result = {
        status,
        error: err ?? err?.response,
        errorCode,
        message: isManualRejection
          ? "CR_SECRET WAS REJECTED. update with current secret and re-initialize the client"
          : err?.message,
      };
      if (requested) {
        this._tokenFailure = { at: Date.now(), result };
      }

      return (requested && this._unexpiredToken()) || result;
    }
  }

  public async getAA() {
    return await this._getEntityInfo(EntityType.AA);
  }

  public async getFIP() {
    return await this._getEntityInfo(EntityType.FIP);
  }

  public async getFIU() {
    return await this._getEntityInfo(EntityType.FIU);
  }

  public async getAAById(id: string) {
    return await this._getEntityInfo(EntityType.AA, id);
  }

  public async getFIPById(id: string) {
    return await this._getEntityInfo(EntityType.FIP, id);
  }

  public async getFIUById(id: string) {
    return await this._getEntityInfo(EntityType.FIU, id);
  }

  public async verifyToken(token: string) {
    try {
      const decoded = JWT.decode(token, { complete: true })!;
      const keyId = decoded.header.kid;
      const { iss } = decoded.payload as JwtPayload;
      const res = await this._getPublicKey(iss!, keyId!);
      const payload = JWT.verify(token, res.data, {
        algorithms: ["RS256"],
      });

      if (!payload) {
        return { isVerified: false };
      }

      return { isVerified: true, payload };
    } catch (err) {
      this._logger.error({
        message: "Issue in token verification",
        err,
      });
      return Promise.resolve({ isVerified: false });
    }
  }

  public async prefetchIopIssuerKeys(): Promise<boolean> {
    if (!this._iop?.issuer) {
      this._logger.warn({ message: "IOP_ISSUER is not configured" });
      return false;
    }

    return Boolean(await this._getIopJwks());
  }

  public async verifyIopApiKey(token: string): Promise<IopApiKeyResult> {
    const { issuer, audience } = this._iop ?? {};
    let reason: "invalid" | "unavailable" = "invalid";
    try {
      if (!issuer) {
        reason = "unavailable";
        return {
          isVerified: false,
          reason,
          message: "Issuer is not configured",
        };
      }
      const decoded = JWT.decode(token, { complete: true });
      const payload = decoded?.payload;

      if (
        !decoded ||
        typeof payload !== "object" ||
        decoded.header.alg !== "RS256"
      ) {
        return {
          isVerified: false,
          reason,
          message: "Unsupported API Key",
        };
      }

      if (payload.iss !== issuer) {
        return {
          isVerified: false,
          reason,
          message: "Invalid Issuer",
        };
      }

      const kid = decoded.header.kid;
      if (!kid) {
        return {
          isVerified: false,
          reason,
          message: "Invalid KID",
        };
      }

      const keys = await this._getIopJwks(kid);
      if (!keys) {
        reason = "unavailable";
        return {
          isVerified: false,
          reason,
          message: "keys are not available",
        };
      }

      const jwk = keys.find((k) => k.kid === kid && k.kty === "RSA");
      if (!jwk) {
        reason = "unavailable";
        return {
          isVerified: false,
          reason,
          message: "unknown key",
        };
      }

      const verified = JWT.verify(token, toPem(jwk.n, jwk.e), {
        algorithms: ["RS256"],
        clockTolerance: 60,
        issuer,
        ...(audience && { audience }),
      }) as JwtPayload;

      if (
        typeof verified !== "object" ||
        !verified.exp ||
        !verified.azp ||
        !isIopToken(verified)
      ) {
        return {
          isVerified: false,
          reason,
          message: "not all informtion is avaibale in the JWT Payload",
        };
      }

      return {
        isVerified: true,
        senderId: verified.azp,
        payload: verified,
      };
    } catch (err: any) {
      this._logger.error({
        message: "Issues in IOP key verififcaiton",
        reason,
        error: err?.message,
      });

      return {
        isVerified: false,
        reason,
        message: "Issues in IOP key verififcaiton",
      };
    }
  }
}

export default CentralRegistry;
