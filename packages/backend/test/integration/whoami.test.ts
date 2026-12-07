import { MongoMemoryServer } from "mongodb-memory-server";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { ControlDb } from "../../src/db/control.js";
import { buildServer } from "../../src/build-server.js";
import { _resetOrgCacheForTests } from "../../src/ingest/edge.js";

/**
 * `GET /whoami` is how the dashboard tells saved keys apart: it names each one after its org. It
 * must answer with the key's own org only, and refuse revoked keys and disabled orgs the same way
 * every other route does.
 */

let mongo: MongoMemoryServer;
let controlDb: ControlDb;
let app: FastifyInstance;

const ACME = {
  orgId: "acme",
  name: "Acme Checkout",
  dbName: "bugbuster_org_acme",
  apiKey: "key-acme",
};
const BETA = {
  orgId: "beta",
  name: "Beta Billing",
  dbName: "bugbuster_org_beta",
  apiKey: "key-beta",
};

const whoami = (apiKey?: string) =>
  app.inject({
    method: "GET",
    url: "/whoami",
    headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {},
  });

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  controlDb = new ControlDb(mongo.getUri());
  await controlDb.connect();
  await controlDb.createOrg({ ...ACME, keyName: "checkout-api" });
  await controlDb.createOrg(BETA);
  app = buildServer(
    { port: 0, controlDbUri: mongo.getUri(), ingestMaxBodyBytes: 1024 * 1024 },
    controlDb,
  );
  await app.ready();
});

beforeEach(() => {
  _resetOrgCacheForTests();
});

afterAll(async () => {
  await app.close();
  await controlDb.close();
  await mongo.stop();
});

describe("GET /whoami", () => {
  it("names the key's own org and the key", async () => {
    const res = await whoami(ACME.apiKey);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      orgId: "acme",
      orgName: "Acme Checkout",
      keyName: "checkout-api",
    });

    const beta = await whoami(BETA.apiKey);
    expect(beta.json()).toEqual({ orgId: "beta", orgName: "Beta Billing", keyName: "Default key" });
  });

  it("answers CORS-readable, so the dashboard on another origin can call it", async () => {
    const res = await whoami(ACME.apiKey);
    expect(res.headers["access-control-allow-origin"]).toBe("*");
  });

  it("shows an org's new name after a rename", async () => {
    await controlDb.updateOrg("beta", { name: "Beta Payments" });
    _resetOrgCacheForTests();
    expect((await whoami(BETA.apiKey)).json().orgName).toBe("Beta Payments");
  });

  it("refuses a missing or unknown key with 401", async () => {
    expect((await whoami()).statusCode).toBe(401);
    expect((await whoami("not-a-key")).statusCode).toBe(401);
  });

  it("refuses a revoked key with 401", async () => {
    const created = await controlDb.createKey("acme", "temporary");
    expect((await whoami(created!.apiKey)).statusCode).toBe(200);
    await controlDb.revokeKey("acme", created!.keyId);
    _resetOrgCacheForTests();
    expect((await whoami(created!.apiKey)).statusCode).toBe(401);
  });

  it("refuses a disabled org's key with 403", async () => {
    await controlDb.updateOrg("beta", { disabled: true });
    _resetOrgCacheForTests();
    const res = await whoami(BETA.apiKey);
    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual({ error: "organization is disabled" });
  });
});
