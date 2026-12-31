import { expect } from "chai";
import sinon from "sinon";
import { RedisClientType } from "redis";

import { cache, getRedisCacheObj, ICache } from "../src/cache";

describe("The in-memory cache", () => {
  it("returns the value that was stored", async () => {
    await cache.set("cache-spec-key", "value");

    expect(await cache.get("cache-spec-key")).to.equal("value");
  });

  it("returns undefined for a key that was never stored", async () => {
    expect(await cache.get("cache-spec-missing")).to.be.undefined;
  });

  it("removes an existing key and returns true", async () => {
    await cache.set("cache-spec-remove", "value");

    expect(await cache.remove("cache-spec-remove")).to.be.true;
    expect(await cache.get("cache-spec-remove")).to.be.undefined;
  });

  it("returns false when removing a key that does not exist", async () => {
    expect(await cache.remove("cache-spec-absent")).to.be.false;
  });
});

describe("The Redis cache adapter", () => {
  let redis: {
    set: sinon.SinonStub;
    get: sinon.SinonStub;
    del: sinon.SinonStub;
  };
  let adapter: ICache;

  beforeEach(() => {
    redis = {
      set: sinon.stub().resolves("OK"),
      get: sinon.stub().resolves("value"),
      del: sinon.stub().resolves(1),
    };
    adapter = getRedisCacheObj(redis as unknown as RedisClientType);
  });

  describe("set", () => {
    it("stores the value with the given expiry and returns true", async () => {
      expect(await adapter.set("key", "value", 60)).to.be.true;
      expect(redis.set.calledWith("key", "value", { EX: 60 })).to.be.true;
    });

    it("uses a 20 hour expiry when none is given", async () => {
      await adapter.set("key", "value");

      expect(redis.set.calledWith("key", "value", { EX: 20 * 3600 })).to.be
        .true;
    });

    it("returns false when redis fails", async () => {
      redis.set.rejects(new Error("connection lost"));

      expect(await adapter.set("key", "value", 60)).to.be.false;
    });
  });

  describe("get", () => {
    it("returns the value stored in redis", async () => {
      expect(await adapter.get("key")).to.equal("value");
      expect(redis.get.calledWith("key")).to.be.true;
    });
  });

  describe("remove", () => {
    it("deletes the key and returns true", async () => {
      expect(await adapter.remove("key")).to.be.true;
      expect(redis.del.calledWith("key")).to.be.true;
    });

    it("returns false when redis fails", async () => {
      redis.del.rejects(new Error("connection lost"));

      expect(await adapter.remove("key")).to.be.false;
    });
  });

  describe("setNX", () => {
    it("returns true when the lock is acquired", async () => {
      expect(await adapter.setNX!("lock", "owner", 20)).to.be.true;
      expect(
        redis.set.calledWith("lock", "owner", { NX: true, EX: 20 }),
      ).to.be.true;
    });

    it("returns false when the lock is already held", async () => {
      redis.set.resolves(null);

      expect(await adapter.setNX!("lock", "owner", 20)).to.be.false;
    });

    it("returns false when redis fails", async () => {
      redis.set.rejects(new Error("connection lost"));

      expect(await adapter.setNX!("lock", "owner", 20)).to.be.false;
    });
  });
});
