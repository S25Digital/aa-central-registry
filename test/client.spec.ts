import { expect } from "chai";
import nock from "nock";
import JWT from "jsonwebtoken";
import { addDays } from "date-fns";

import config from "../src/config";
import { isIopToken } from "../src/client";
import { CR_ERRORCODES, EntityType } from "../src/enums";
import { createClient, createMemoryCache } from "./helpers";
import {
  IOP_AUDIENCE,
  IOP_ISSUER,
  IOP_JWKS_PATH,
  jwks,
  signedToken,
  signIopToken,
  withPayload,
} from "./data";

const TOKEN_PATH = "/iam/v1/entity/token/generate";
const SECRET_READ_PATH = "/iam/v1/entity/secret/read";
const SECRET_RESET_PATH = "/iam/v1/entity/secret/reset";
const USER_TOKEN_PATH = "/iam/v1/user/token/generate";
const JWKS_PATH = "/protocol/openid-connect/certs";

const adminBody = new URLSearchParams({
  username: config.username,
  password: config.password,
}).toString();
const entityBody = (secret: string) =>
  new URLSearchParams({ id: config.clientId, secret }).toString();

const mockAdminToken = () =>
  nock(config.tokenUrl)
    .post(USER_TOKEN_PATH, adminBody)
    .reply(200, { accessToken: "admin" });

const mockSecretRead = (secret = "test", daysLeft = 7) =>
  nock(config.tokenUrl)
    .post(SECRET_READ_PATH)
    .matchHeader("Authorization", "admin")
    .reply(200, {
      secret,
      expiresOn: addDays(new Date(), daysLeft).getTime(),
    });

const mockEntityToken = (secret = "test", status = 200) =>
  nock(config.tokenUrl)
    .post(TOKEN_PATH, entityBody(secret))
    .matchHeader("Content-Type", "application/x-www-form-urlencoded")
    .reply(
      status,
      status === 200 ? { accessToken: "token", expiresIn: 86400 } : { message: "Error" },
    );

const mockCredentials = () => {
  mockAdminToken();
  mockSecretRead();
  mockEntityToken();
};

const mockJwks = (
  host = config.tokenUrl,
  path = JWKS_PATH,
  body: object = jwks,
) => nock(host).get(path).reply(200, body);

const iopClient = (iop: Record<string, string> = {}) =>
  createClient({
    iop: { issuer: IOP_ISSUER, audience: IOP_AUDIENCE, ...iop },
  });

type Client = ReturnType<typeof createClient>;

const entityMethods: Record<
  EntityType,
  { list: (c: Client) => Promise<any>; byId: (c: Client, id: string) => Promise<any> }
> = {
  [EntityType.AA]: {
    list: (c) => c.getAA(),
    byId: (c, id) => c.getAAById(id),
  },
  [EntityType.FIP]: {
    list: (c) => c.getFIP(),
    byId: (c, id) => c.getFIPById(id),
  },
  [EntityType.FIU]: {
    list: (c) => c.getFIU(),
    byId: (c, id) => c.getFIUById(id),
  },
};

describe("The Central Registry Client", () => {
  before(() => nock.disableNetConnect());
  afterEach(() => nock.cleanAll());
  after(() => nock.enableNetConnect());

  describe("The getToken method", () => {
    it("generates an entity token using the secret read from Central Registry", async () => {
      const client = createClient();
      mockCredentials();

      const res = await client.getToken();

      expect(res).to.deep.equal({
        status: 200,
        data: { token: "token", expiry: 86400 },
      });
      expect(nock.pendingMocks()).to.be.empty;
    });

    it("returns the cached token without calling Central Registry again", async () => {
      const client = createClient();
      mockCredentials();
      await client.getToken();

      const res = await client.getToken();

      expect(res).to.deep.equal({
        status: 200,
        data: { token: "token", expiry: 86400 },
      });
    });

    it("shares one in-flight token request between concurrent callers", async () => {
      const client = createClient();
      mockCredentials();

      const [first, second] = await Promise.all([
        client.getToken(),
        client.getToken(),
      ]);

      expect(first).to.deep.equal(second);
      expect(first.data.token).to.equal("token");
    });

    it("uses the configured secret and does not read one from Central Registry", async () => {
      const client = createClient({ secret: "manual" });
      mockEntityToken("manual");

      const res = await client.getToken();

      expect(res.status).to.equal(200);
      expect(res.data.token).to.equal("token");
    });

    it("resets the secret before reading it when hard reset is enabled", async () => {
      const client = createClient({ hardResetSecret: true });
      mockAdminToken();
      const reset = nock(config.tokenUrl)
        .post(SECRET_RESET_PATH)
        .reply(200, { secret: "reset-secret" });
      mockEntityToken("reset-secret");

      const res = await client.getToken();

      expect(reset.isDone()).to.be.true;
      expect(res.status).to.equal(200);
    });

    it("resets the secret when it expires within five days", async () => {
      const client = createClient();
      mockAdminToken();
      mockSecretRead("old", 2);
      mockAdminToken();
      const reset = nock(config.tokenUrl)
        .post(SECRET_RESET_PATH)
        .reply(200, { secret: "new" });
      mockEntityToken("new");

      const res = await client.getToken();

      expect(reset.isDone()).to.be.true;
      expect(res.status).to.equal(200);
    });

    it("reads a fresh secret and retries once when the token is rejected", async () => {
      const client = createClient();
      mockAdminToken();
      mockSecretRead("old");
      mockEntityToken("old", 401);
      mockAdminToken();
      mockSecretRead("new");
      mockEntityToken("new");

      const res = await client.getToken();

      expect(res.status).to.equal(200);
      expect(res.data.token).to.equal("token");
    });

    it("reports a rejected manual secret with the manual secret error code", async () => {
      const client = createClient({ secret: "bad" });
      mockEntityToken("bad", 401);

      const res = await client.getToken();

      expect(res.status).to.equal(401);
      expect(res.errorCode).to.equal(CR_ERRORCODES.MANUAL_SECRECT_REJECTED);
      expect(res.message).to.be.a("string");
    });

    it("returns the failure status when token generation fails", async () => {
      const client = createClient();
      mockAdminToken();
      mockSecretRead();
      mockEntityToken("test", 400);

      const res = await client.getToken();

      expect(res.status).to.equal(400);
      expect(res.data).to.be.undefined;
    });

    it("returns the recent failure without calling Central Registry again", async () => {
      const client = createClient();
      mockAdminToken();
      mockSecretRead();
      mockEntityToken("test", 400);
      const first = await client.getToken();

      const second = await client.getToken();

      expect(first.status).to.equal(400);
      expect(second.status).to.equal(400);
    });

    it("returns 429 when another instance holds the token lock", async () => {
      const cache = Object.assign(createMemoryCache(), {
        setNX: async () => false,
      });
      const client = createClient({ cache });

      const res = await client.getToken();

      expect(res.status).to.equal(429);
      expect(res.errorCode).to.equal(
        CR_ERRORCODES.TOKEN_GENERATION_IN_PROGRESS,
      );
      expect(res.retryAfter).to.equal(1);
    });
  });

  Object.values(EntityType).forEach((entity) => {
    describe(`The entity methods for ${entity}`, () => {
      const { list, byId } = entityMethods[entity];

      it("returns the list of entities as it is received", async () => {
        const client = createClient();
        mockCredentials();
        nock(config.baseUrl)
          .get(`/entityInfo/${entity}`)
          .matchHeader("authorization", "Bearer token")
          .reply(200, [{ foo: "bar" }]);

        const res = await list(client);

        expect(res).to.deep.equal({ status: 200, data: [{ foo: "bar" }] });
      });

      it("returns the entity for a specific id as it is received", async () => {
        const client = createClient();
        mockCredentials();
        nock(config.baseUrl)
          .get(`/entityInfo/${entity}/test`)
          .matchHeader("authorization", "Bearer token")
          .reply(200, { foo: "bar" });

        const res = await byId(client, "test");

        expect(res).to.deep.equal({ status: 200, data: { foo: "bar" } });
      });

      it("returns the status and error when the entity lookup fails", async () => {
        const client = createClient();
        mockCredentials();
        nock(config.baseUrl)
          .get(`/entityInfo/${entity}/missing`)
          .reply(404, { message: "not found" });

        const res = await byId(client, "missing");

        expect(res.status).to.equal(404);
        expect(res.error).to.deep.equal({ message: "not found" });
      });
    });
  });

  describe("The verifyToken method", () => {
    it("verifies a token signed with a key published by the issuer", async () => {
      const client = createClient();
      mockJwks();

      const res = await client.verifyToken(signedToken);

      expect(res).to.deep.equal({
        isVerified: true,
        payload: { foo: "bar", iss: "http://api.example" },
      });
    });

    it("uses the cached public key for later verifications", async () => {
      const client = createClient();
      mockJwks();
      await client.verifyToken(signedToken);

      const res = await client.verifyToken(signedToken);

      expect(res.isVerified).to.be.true;
    });

    it("rejects a token whose key id is not published by the issuer", async () => {
      const client = createClient();
      mockJwks(config.tokenUrl, JWKS_PATH, {
        keys: [{ ...jwks.keys[0], kid: "test1" }],
      });

      const res = await client.verifyToken(signedToken);

      expect(res).to.deep.equal({ isVerified: false });
    });

    it("rejects a token whose payload was altered after signing", async () => {
      const client = createClient();
      mockJwks();
      const forged = withPayload(signedToken, {
        foo: "evil",
        iss: "http://api.example",
      });

      const res = await client.verifyToken(forged);

      expect(res).to.deep.equal({ isVerified: false });
    });

    it("rejects a malformed token", async () => {
      const client = createClient();

      const res = await client.verifyToken("not-a-jwt");

      expect(res).to.deep.equal({ isVerified: false });
    });
  });

  describe("The IOP helpers", () => {
    describe("isIopToken", () => {
      it("identifies a token with token_use set to iop", () => {
        expect(isIopToken({ token_use: "iop" })).to.be.true;
      });

      it("does not identify other tokens as IOP tokens", () => {
        expect(isIopToken({ token_use: "access" })).to.be.false;
        expect(isIopToken()).to.be.false;
      });
    });

    describe("prefetchIopIssuerKeys", () => {
      it("returns false when no issuer is configured", async () => {
        const client = createClient();

        expect(await client.prefetchIopIssuerKeys()).to.be.false;
      });

      it("fetches the issuer keys and caches them", async () => {
        const client = iopClient();
        mockJwks(IOP_ISSUER, IOP_JWKS_PATH);

        expect(await client.prefetchIopIssuerKeys()).to.be.true;
        expect(await client.prefetchIopIssuerKeys()).to.be.true;
      });

      it("fetches the keys from the configured JWKS url", async () => {
        const client = iopClient({ issuerJwksUrl: "http://keys.example/jwks" });
        mockJwks("http://keys.example", "/jwks");

        expect(await client.prefetchIopIssuerKeys()).to.be.true;
      });

      it("returns false when the issuer keys cannot be fetched", async () => {
        const client = iopClient();
        nock(IOP_ISSUER).get(IOP_JWKS_PATH).reply(500, {});

        expect(await client.prefetchIopIssuerKeys()).to.be.false;
      });

      it("returns false when the issuer response has no keys", async () => {
        const client = iopClient();
        nock(IOP_ISSUER).get(IOP_JWKS_PATH).reply(200, { error: "none" });

        expect(await client.prefetchIopIssuerKeys()).to.be.false;
      });
    });

    describe("verifyIopApiKey", () => {
      it("verifies a valid IOP token and returns the sender", async () => {
        const client = iopClient();
        mockJwks(IOP_ISSUER, IOP_JWKS_PATH);

        const res = await client.verifyIopApiKey(signIopToken());

        expect(res.isVerified).to.be.true;
        if (res.isVerified) {
          expect(res.senderId).to.equal("sender-1");
          expect(res.payload.token_use).to.equal("iop");
        }
      });

      it("reuses the cached issuer keys for later verifications", async () => {
        const client = iopClient();
        mockJwks(IOP_ISSUER, IOP_JWKS_PATH);
        await client.verifyIopApiKey(signIopToken());

        const res = await client.verifyIopApiKey(signIopToken());

        expect(res.isVerified).to.be.true;
      });

      it("reports the issuer as unavailable when none is configured", async () => {
        const client = createClient();

        const res = await client.verifyIopApiKey(signIopToken());

        expect(res).to.include({ isVerified: false, reason: "unavailable" });
      });

      it("rejects a token that is not a supported signed JWT", async () => {
        const client = iopClient();

        const res = await client.verifyIopApiKey("not-a-jwt");

        expect(res).to.include({ isVerified: false, reason: "invalid" });
      });

      it("rejects a token that is not signed with RS256", async () => {
        const client = iopClient();
        const hs256 = JWT.sign(
          { token_use: "iop", azp: "sender-1", iss: IOP_ISSUER },
          "secret",
          { algorithm: "HS256" },
        );

        const res = await client.verifyIopApiKey(hs256);

        expect(res).to.include({ isVerified: false, reason: "invalid" });
      });

      it("rejects a token issued by another issuer", async () => {
        const client = iopClient();

        const res = await client.verifyIopApiKey(
          signIopToken({ iss: "http://evil.example" }),
        );

        expect(res).to.include({ isVerified: false, reason: "invalid" });
      });

      it("rejects a token without a key id", async () => {
        const client = iopClient();

        const res = await client.verifyIopApiKey(
          signIopToken({}, { withKid: false }),
        );

        expect(res).to.include({ isVerified: false, reason: "invalid" });
      });

      it("reports the keys as unavailable when they cannot be fetched", async () => {
        const client = iopClient();
        nock(IOP_ISSUER).get(IOP_JWKS_PATH).reply(500, {});

        const res = await client.verifyIopApiKey(signIopToken());

        expect(res).to.include({ isVerified: false, reason: "unavailable" });
      });

      it("reports the key as unavailable when the key id is not published", async () => {
        const client = iopClient();
        nock(IOP_ISSUER)
          .get(IOP_JWKS_PATH)
          .reply(200, { keys: [{ ...jwks.keys[0], kid: "other" }] });

        const res = await client.verifyIopApiKey(signIopToken());

        expect(res).to.include({ isVerified: false, reason: "unavailable" });
      });

      it("rejects a token whose signature does not match its payload", async () => {
        const client = iopClient();
        mockJwks(IOP_ISSUER, IOP_JWKS_PATH);
        const token = signIopToken();
        const forged = withPayload(token, {
          ...(JWT.decode(token) as object),
          azp: "attacker",
        });

        const res = await client.verifyIopApiKey(forged);

        expect(res).to.include({ isVerified: false, reason: "invalid" });
      });

      it("rejects an expired token", async () => {
        const client = iopClient();
        mockJwks(IOP_ISSUER, IOP_JWKS_PATH);

        const res = await client.verifyIopApiKey(
          signIopToken({ exp: Math.floor(Date.now() / 1000) - 3600 }),
        );

        expect(res).to.include({ isVerified: false, reason: "invalid" });
      });

      it("rejects a token meant for another audience", async () => {
        const client = iopClient();
        mockJwks(IOP_ISSUER, IOP_JWKS_PATH);

        const res = await client.verifyIopApiKey(
          signIopToken({ aud: "another-service" }),
        );

        expect(res).to.include({ isVerified: false, reason: "invalid" });
      });

      it("rejects a token that is not an IOP token", async () => {
        const client = iopClient();
        mockJwks(IOP_ISSUER, IOP_JWKS_PATH);

        const res = await client.verifyIopApiKey(
          signIopToken({ token_use: "access" }),
        );

        expect(res).to.include({ isVerified: false, reason: "invalid" });
      });

      it("rejects a token without an authorized party", async () => {
        const client = iopClient();
        mockJwks(IOP_ISSUER, IOP_JWKS_PATH);

        const res = await client.verifyIopApiKey(
          signIopToken({ azp: undefined }),
        );

        expect(res).to.include({ isVerified: false, reason: "invalid" });
      });
    });
  });
});
