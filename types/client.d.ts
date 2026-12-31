import { AxiosInstance } from "axios";
import JWT, { JwtPayload } from "jsonwebtoken";
import { ICache } from "./cache";
import { Logger } from "pino";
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
export type IopApiKeyResult = {
    isVerified: true;
    senderId: string;
    payload: JwtPayload;
} | {
    isVerified: false;
    reason: "invalid" | "unavailable";
    message: string;
};
export declare function isIopToken(payload?: Record<string, any>): boolean;
declare class CentralRegistry {
    private readonly _baseUrl;
    private readonly _clientId;
    private readonly _httpClient;
    private readonly _cache;
    private readonly _tokenUrl;
    private readonly _username;
    private readonly _password;
    private readonly _hardResetSecret;
    private readonly _logger;
    private readonly _secret?;
    private readonly _iop?;
    private _pendingTokenRequest;
    private _tokenFailure?;
    private _lastToken?;
    private _iopJwks?;
    private _iopJwksAttemptAt;
    private _iopJwksRequest?;
    constructor(opts: ICentralRegistry);
    private _generateUserAuthToken;
    private _resetSecret;
    private _getSecret;
    private _generateToken;
    private _getEntityInfo;
    private _getPublicKey;
    private _unexpiredToken;
    private _iopJwksUrl;
    private _fetchIopJwks;
    private _getIopJwks;
    getToken(): Promise<any>;
    getAA(): Promise<{
        status: number;
        data: any;
        error?: undefined;
    } | {
        status: any;
        error: any;
        data?: undefined;
    }>;
    getFIP(): Promise<{
        status: number;
        data: any;
        error?: undefined;
    } | {
        status: any;
        error: any;
        data?: undefined;
    }>;
    getFIU(): Promise<{
        status: number;
        data: any;
        error?: undefined;
    } | {
        status: any;
        error: any;
        data?: undefined;
    }>;
    getAAById(id: string): Promise<{
        status: number;
        data: any;
        error?: undefined;
    } | {
        status: any;
        error: any;
        data?: undefined;
    }>;
    getFIPById(id: string): Promise<{
        status: number;
        data: any;
        error?: undefined;
    } | {
        status: any;
        error: any;
        data?: undefined;
    }>;
    getFIUById(id: string): Promise<{
        status: number;
        data: any;
        error?: undefined;
    } | {
        status: any;
        error: any;
        data?: undefined;
    }>;
    verifyToken(token: string): Promise<{
        isVerified: boolean;
        payload?: undefined;
    } | {
        isVerified: boolean;
        payload: string | JWT.JwtPayload;
    }>;
    prefetchIopIssuerKeys(): Promise<boolean>;
    verifyIopApiKey(token: string): Promise<IopApiKeyResult>;
}
export default CentralRegistry;
