import { expect } from "chai";
import nock from "nock";

import getCRClient, { getRedisCache } from "../src";
import CentralRegistry from "../src/client";
import config from "../src/config";

describe("The Get Client", () => {
  before(() => {
    nock.disableNetConnect();
    nock(config.tokenUrl)
      .persist()
      .post("/iam/v1/user/token/generate")
      .reply(200, { accessToken: "admin" });
    nock(config.tokenUrl)
      .persist()
      .post("/iam/v1/entity/secret/read")
      .reply(200, {
        secret: "test",
        expiresOn: Date.now() + 7 * 24 * 3600 * 1000,
      });
    nock(config.tokenUrl)
      .persist()
      .post("/iam/v1/entity/token/generate")
      .reply(200, { accessToken: "token", expiresIn: 86400 });
  });

  after(() => {
    nock.cleanAll();
    nock.enableNetConnect();
  });

  it("should return the instance of the Client", async () => {
    const client = getCRClient();

    expect(client).to.be.instanceOf(CentralRegistry);
    expect(await client.getToken()).to.deep.include({ status: 200 });
  });

  it("should return the same instance on every call", () => {
    expect(getCRClient()).to.equal(getCRClient());
  });

  describe("The getRedisCache method", () => {
    it("should reject when no connection url is given", async () => {
      let error: Error | undefined;
      try {
        await getRedisCache("");
      } catch (err) {
        error = err as Error;
      }

      expect(error?.message).to.equal("Connection url is required");
    });
  });
});
