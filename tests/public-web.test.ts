import assert from "node:assert/strict";
import { test } from "node:test";
import {
  PublicWebSession,
  boundedText,
  discardResponseBody,
  linksFromHtml,
  permittedFetch,
  robotsAllows,
  sitemapUrlsFromRobots,
  urlsFromSitemap,
} from "../src/lib/public-web";
import { STRUCTURED_CAREER_VERIFIER_USER_AGENT } from "../src/lib/uas";
import type { FetchInput } from "./helpers/fetch-jail";

const html = (body: string) => new Response(body, { headers: { "content-type": "text/html" } });

const stubFetch = (
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>
) => {
  const calls: Array<{ url: string; userAgent: string | null; redirect: string | null }> = [];
  const fetcher = (async (input: FetchInput, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    calls.push({
      url,
      userAgent: new Headers(init?.headers).get("user-agent"),
      redirect: init?.redirect ?? null,
    });
    return handler(url, init);
  }) as typeof fetch;
  return { fetcher, calls };
};

test("robots rules follow the ported longest-match policy", () => {
  assert.equal(robotsAllows("", "/anything"), true);
  assert.equal(robotsAllows("User-agent: *\nDisallow: /private", "/private/page"), false);
  assert.equal(robotsAllows("User-agent: *\nDisallow: /private", "/public"), true);
  assert.equal(
    robotsAllows("User-agent: *\nDisallow: /private\nAllow: /private/public", "/private/public"),
    true
  );
  assert.equal(
    robotsAllows("User-agent: *\nDisallow: /private\nAllow: /private/public", "/private/other"),
    false
  );
  // Equal-length rules favour Allow.
  assert.equal(robotsAllows("User-agent: *\nDisallow: /a\nAllow: /a", "/a"), true);
  assert.equal(robotsAllows("User-agent: *\nDisallow: /exact$", "/exact"), false);
  assert.equal(robotsAllows("User-agent: *\nDisallow: /exact$", "/exactly"), true);
  assert.equal(robotsAllows("User-agent: *\nDisallow: /*.pdf", "/docs/file.pdf"), false);
  assert.equal(robotsAllows("User-agent: *\nDisallow: /*.pdf", "/docs/file.txt"), true);
  assert.equal(robotsAllows("User-agent: *\nDisallow:", "/anything"), true);
});

test("robots groups prefer a matching agent over the wildcard group", () => {
  const robots = [
    "# comment",
    "User-agent: googlebot # inline comment",
    "Disallow: /google-only",
    "",
    "User-agent: *",
    "Disallow: /everyone",
  ].join("\n");
  assert.equal(robotsAllows(robots, "/google-only"), true);
  assert.equal(robotsAllows(robots, "/everyone"), false);
  const specific = "User-agent: general-jobs-index\nDisallow: /nope";
  assert.equal(robotsAllows(specific, "/nope"), false);
  assert.equal(robotsAllows(specific, "/fine"), true);
});

test("links and sitemaps are extracted and filtered to https", () => {
  const links = linksFromHtml(
    [
      '<a href="/jobs/1">One</a>',
      '<a href="https://other.example/jobs/2">Two</a>',
      '<a href="http://insecure.example/jobs/3">Three</a>',
      '<a href="#anchor">Anchor</a>',
      '<a href="/jobs/1">Duplicate</a>',
      '<a href="http://[invalid">Broken</a>',
    ].join(""),
    "https://acme.example/careers"
  );
  assert.deepEqual(links, [
    "https://acme.example/jobs/1",
    "https://other.example/jobs/2",
  ]);

  assert.deepEqual(
    sitemapUrlsFromRobots("Sitemap: https://a.example/sitemap.xml\nsitemap: https://b.example/s.xml"),
    ["https://a.example/sitemap.xml", "https://b.example/s.xml"]
  );
  assert.deepEqual(sitemapUrlsFromRobots("User-agent: *\nDisallow:"), []);
  assert.deepEqual(
    urlsFromSitemap(
      [
        "<url><loc>https://a.example/jobs/1</loc></url>",
        "<url><loc> https://a.example/jobs/2&amp;x=1 </loc></url>",
        "<url><loc>http://a.example/jobs/3</loc></url>",
        "<url><loc>not a url</loc></url>",
      ].join("")
    ),
    ["https://a.example/jobs/1", "https://a.example/jobs/2&x=1"]
  );
});

test("boundedText enforces the declared and streaming byte limits", async () => {
  assert.equal(await boundedText(html("hello"), 100), "hello");
  assert.equal(await boundedText(new Response(null), 100), "");
  assert.equal(await boundedText(html("x".repeat(10)), 10), "x".repeat(10));
  await assert.rejects(boundedText(html("x".repeat(11)), 10), /public_document_too_large/);
  const oversized = new Response("x".repeat(200), { headers: { "content-length": "200" } });
  await assert.rejects(boundedText(oversized, 10), /public_document_too_large/);
  const stream = new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("a".repeat(8)));
        controller.enqueue(new TextEncoder().encode("b".repeat(8)));
        controller.close();
      },
    })
  );
  await assert.rejects(boundedText(stream, 10), /public_document_too_large/);
  await discardResponseBody(new Response("ignored"));
});

test("the session refuses plain http before any request", async () => {
  const { fetcher, calls } = stubFetch(() => html("nope"));
  const session = new PublicWebSession(fetcher);
  await assert.rejects(session.fetch("http://acme.example/careers"), /public_web_requires_https/);
  assert.deepEqual(calls, []);
});

test("the session honours robots.txt and sends the rebranded user agent", async () => {
  const { fetcher, calls } = stubFetch((url) => {
    if (url.endsWith("/robots.txt")) {
      return html("User-agent: *\nDisallow: /private");
    }
    return html("<h1>Open</h1>");
  });
  const session = new PublicWebSession(fetcher);
  const allowed = await session.fetch("https://acme.example/public");
  assert.equal(allowed.status, 200);
  assert.equal(await allowed.text(), "<h1>Open</h1>");
  await assert.rejects(
    session.fetch("https://acme.example/private/x"),
    /robots_policy_disallows_discovery/
  );
  assert.deepEqual(calls.map((call) => call.url), [
    "https://acme.example/robots.txt",
    "https://acme.example/public",
  ]);
  assert.equal(calls[1].userAgent, STRUCTURED_CAREER_VERIFIER_USER_AGENT);
  assert.equal(calls[1].redirect, "manual");
  assert.ok(calls.every((call) => call.userAgent === STRUCTURED_CAREER_VERIFIER_USER_AGENT));
});

test("robots.txt is cached per origin and 404 means allow-all", async () => {
  const { fetcher, calls } = stubFetch((url) =>
    url.endsWith("/robots.txt") ? new Response("", { status: 404 }) : html("ok")
  );
  const session = new PublicWebSession(fetcher);
  await session.fetch("https://acme.example/a");
  await session.fetch("https://acme.example/b");
  await session.fetch("https://acme.example/c");
  assert.deepEqual(calls.map((call) => call.url), [
    "https://acme.example/robots.txt",
    "https://acme.example/a",
    "https://acme.example/b",
    "https://acme.example/c",
  ]);
});

test("redirects must stay on https and respect the hop limit", async () => {
  const { fetcher, calls } = stubFetch((url) => {
    if (url.endsWith("/robots.txt")) return html("User-agent: *\nAllow: /");
    if (url === "https://acme.example/old") {
      return new Response(null, { status: 301, headers: { location: "https://acme.example/new" } });
    }
    if (url === "https://acme.example/new") return html("moved");
    if (url === "https://acme.example/downgrade") {
      return new Response(null, { status: 302, headers: { location: "http://acme.example/plain" } });
    }
    if (url.startsWith("https://acme.example/loop")) {
      return new Response(null, { status: 302, headers: { location: "https://acme.example/loop-again" } });
    }
    if (url === "https://acme.example/loop-again") {
      return new Response(null, { status: 302, headers: { location: "https://acme.example/loop" } });
    }
    return new Response("missing", { status: 404 });
  });
  const session = new PublicWebSession(fetcher);
  const moved = await session.fetch("https://acme.example/old");
  assert.equal(await moved.text(), "moved");
  await assert.rejects(session.fetch("https://acme.example/downgrade"), /discovery_redirect_not_https/);
  await assert.rejects(session.fetch("https://acme.example/loop"), /discovery_redirect_limit_exceeded/);
  assert.ok(calls.filter((call) => call.url.endsWith("/robots.txt")).length <= 2);
});

test("robots.txt redirects are followed but must stay on https", async () => {
  const { fetcher } = stubFetch((url) => {
    if (url === "https://acme.example/robots.txt") {
      return new Response(null, { status: 301, headers: { location: "https://acme.example/robots-v2.txt" } });
    }
    if (url === "https://acme.example/robots-v2.txt") {
      return html("User-agent: *\nDisallow: /blocked");
    }
    if (url.endsWith("/robots.txt")) {
      return new Response(null, { status: 301, headers: { location: "http://insecure.example/robots.txt" } });
    }
    return html("page");
  });
  const session = new PublicWebSession(fetcher);
  await assert.rejects(session.fetch("https://acme.example/blocked"), /robots_policy_disallows_discovery/);
  const insecure = new PublicWebSession(fetcher);
  await assert.rejects(insecure.fetch("https://insecure.example/x"), /robots_redirect_not_https/);
});

test("robots redirects without a location and beyond the limit fail", async () => {
  const { fetcher } = stubFetch((url) => {
    if (url.endsWith("/robots.txt")) return new Response(null, { status: 302 });
    return html("page");
  });
  await assert.rejects(
    new PublicWebSession(fetcher).fetch("https://acme.example/x"),
    /robots_redirect_missing_location/
  );
  const { fetcher: looping } = stubFetch(
    () => new Response(null, { status: 302, headers: { location: "https://acme.example/r" } })
  );
  await assert.rejects(
    new PublicWebSession(looping).fetch("https://acme.example/x"),
    /robots_redirect_limit_exceeded/
  );
});

test("sitemapUrls prefers explicit sitemaps and falls back to the root", async () => {
  const explicit = stubFetch((url) =>
    url.endsWith("/robots.txt") ? html("Sitemap: https://acme.example/sitemap-jobs.xml") : html("")
  );
  assert.deepEqual(await new PublicWebSession(explicit.fetcher).sitemapUrls("https://acme.example"), [
    "https://acme.example/sitemap-jobs.xml",
  ]);
  const fallback = stubFetch((url) => (url.endsWith("/robots.txt") ? html("") : html("")));
  assert.deepEqual(await new PublicWebSession(fallback.fetcher).sitemapUrls("https://acme.example"), [
    "https://acme.example/sitemap.xml",
  ]);
});

test("permittedFetch surfaces non-ok responses as source errors", async () => {
  const ok = stubFetch((url) => (url.endsWith("/robots.txt") ? html("") : html("body")));
  const response = await permittedFetch("https://acme.example/careers", ok.fetcher);
  assert.equal(response.status, 200);
  const broken = stubFetch((url) =>
    url.endsWith("/robots.txt") ? html("") : new Response("nope", { status: 503 })
  );
  await assert.rejects(
    permittedFetch("https://acme.example/careers", broken.fetcher),
    /discovery_source_http_503/
  );
});
