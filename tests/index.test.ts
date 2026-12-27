import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, jest } from "@jest/globals";

import nock from "nock";
import { handler } from "../src/index";

import sampleEvent from "../events/event.json";

// Mock console methods to suppress output during tests
let errorSpy: any;

beforeAll(() => {
  nock.disableNetConnect();
});

beforeEach(() => {
  delete process.env.CLOUDFLARE_API_TOKEN;
  delete process.env.CLOUDFLARE_ZONE_ID;
  delete process.env.BASE_URL;
  delete process.env.CLOUDFLARE_ZONE_ID_2;
  delete process.env.BASE_URL_2;
  delete process.env.KEY_FILTER;
  jest.spyOn(console, 'info').mockImplementation(() => {});
  errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
});

describe("test handler", () => {
  test("ensures require env vars are set", async () => {
    await expect(handler(sampleEvent)).rejects.toThrow(
      "CLOUDFLARE_API_TOKEN is not set",
    );

    process.env.CLOUDFLARE_API_TOKEN = "test";
    await expect(handler(sampleEvent)).rejects.toThrow(
      "CLOUDFLARE_ZONE_ID is not set",
    );

    process.env.CLOUDFLARE_ZONE_ID = "test";
    await expect(handler(sampleEvent)).rejects.toThrow(
      "BASE_URL is not set",
    );

    process.env.BASE_URL = "test";
    nock("https://api.cloudflare.com")
      .post(`/client/v4/zones/${process.env.CLOUDFLARE_ZONE_ID}/purge_cache`)
      .reply(200, { success: true });
    await expect(handler(sampleEvent)).resolves.toBeUndefined();
  });

  const setEnv = () => {
    process.env.CLOUDFLARE_API_TOKEN = "testToken";
    process.env.CLOUDFLARE_ZONE_ID = "testZone1";
    process.env.BASE_URL = "example.com";
  };

  const eventFor = (...keys: string[]) => ({
    Records: keys.map(key => ({
      ...sampleEvent.Records[0],
      s3: { ...sampleEvent.Records[0].s3, object: { ...sampleEvent.Records[0].s3.object, key } },
    })),
  });

  const urls = (...paths: string[]) => paths.flatMap(p => [p, `${p}?_=true`]);

  const expectPurge = (files: string[], zone = "testZone1") =>
    nock("https://api.cloudflare.com").post(`/client/v4/zones/${zone}/purge_cache`, { files });

  const rateLimit = (retryAfter: string) =>
    [429, { success: false }, { "retry-after": retryAfter }] as const;

  test("purges the URL of every record in one request", async () => {
    setEnv();
    expectPurge(urls("https://example.com/pages/P1/v2-beta/config.json", "https://example.com/pages/P2/theme.json"))
      .matchHeader("authorization", "Bearer testToken")
      .reply(200, { success: true });

    await handler(eventFor("pages/P1/v2-beta/config.json", "pages/P2/theme.json"));
  });

  test("decodes the S3 key and encodes it like a browser", async () => {
    setEnv();
    process.env.BASE_URL = "https://example.com/";
    expectPurge(urls("https://example.com/pages/a%20b/c+d@e/%C3%A9%23%25.html"))
      .reply(200, { success: true });

    await handler(eventFor("pages/a+b/c%2Bd%40e/%C3%A9%23%25.html"));
  });

  test("purges both zones", async () => {
    setEnv();
    process.env.CLOUDFLARE_ZONE_ID_2 = "testZone2";
    process.env.BASE_URL_2 = "example2.com";
    expectPurge(urls("https://example.com/a.json")).reply(200, { success: true });
    expectPurge(urls("https://example2.com/a.json"), "testZone2").reply(200, { success: true });

    await handler(eventFor("a.json"));
  });

  test("ignores the second zone without BASE_URL_2", async () => {
    setEnv();
    process.env.CLOUDFLARE_ZONE_ID_2 = "testZone2";
    expectPurge(urls("https://example.com/a.json")).reply(200, { success: true });

    await handler(eventFor("a.json"));
  });

  test("KEY_FILTER limits the purge to matching directories", async () => {
    setEnv();
    process.env.KEY_FILTER = "Peuc";
    expectPurge(urls("https://example.com/pages/Peuc1/a.json")).reply(200, { success: true });

    await handler(eventFor("pages/Peuc1/a.json", "pages/P2/a.json"));
    // no request at all when nothing matches
    await handler(eventFor("pages/P2/Peuc.json"));
  });

  test("retries a 429 after Retry-After", async () => {
    setEnv();
    jest.spyOn(Math, "random").mockReturnValue(0);
    expectPurge(urls("https://example.com/a.json"))
      .reply(...rateLimit("0.01"))
      .post("/client/v4/zones/testZone1/purge_cache")
      .reply(200, { success: true });

    await handler(eventFor("a.json"));
    expect(errorSpy).not.toHaveBeenCalled();
  });

  test("does not throw when the 429 persists, and logs one error line", async () => {
    setEnv();
    jest.spyOn(Math, "random").mockReturnValue(0);
    expectPurge(urls("https://example.com/a.json")).times(3).reply(...rateLimit("0.01"));

    await expect(handler(eventFor("a.json"))).resolves.toBeUndefined();
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(JSON.parse(errorSpy.mock.calls[0][0])).toMatchObject({ zoneId: "testZone1", attempts: 3 });
  });

  test("gives up at once when Retry-After is longer than the wait budget", async () => {
    setEnv();
    expectPurge(urls("https://example.com/a.json")).reply(...rateLimit("60"));

    await expect(handler(eventFor("a.json"))).resolves.toBeUndefined();
    expect(errorSpy).toHaveBeenCalledTimes(1);
  });

  test("throws on other errors, also when another zone is rate limited", async () => {
    setEnv();
    process.env.CLOUDFLARE_ZONE_ID_2 = "testZone2";
    process.env.BASE_URL_2 = "example2.com";
    jest.spyOn(Math, "random").mockReturnValue(0);
    expectPurge(urls("https://example.com/a.json")).reply(...rateLimit("60"));
    expectPurge(urls("https://example2.com/a.json"), "testZone2").times(3).reply(400, { success: false });

    await expect(handler(eventFor("a.json"))).rejects.toThrow("Failed to purge cache in 1 zone(s): testZone2");
  });
});

afterEach(() => {
  const pending = nock.pendingMocks();
  nock.cleanAll();
  jest.restoreAllMocks();
  expect(pending).toStrictEqual([]);
});

afterAll(() => {
  nock.enableNetConnect();
});
