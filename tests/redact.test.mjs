import assert from "node:assert/strict";
import { test } from "node:test";

import { createRedactor, redactText } from "../engine/redact.mjs";

test("masks emails, UUIDs, gamertags, IPs", () => {
  const out = redactText("user@example.com / 00000000-0000-4000-8000-000000000001 / ExamplePlayer#1234 / 192.168.1.50");
  assert.ok(!out.includes("user@example.com"));
  assert.ok(!out.includes("00000000-0000-4000-8000-000000000001"));
  assert.ok(!out.includes("ExamplePlayer#1234"));
  assert.ok(!out.includes("192.168.1.50"));
  assert.match(out, /<email#1>/);
  assert.match(out, /<uuid#1>/);
  assert.match(out, /<gamertag#1>/);
  assert.match(out, /<ip#1>/);
});

test("masks JWTs, bearer tokens and home directory paths", () => {
  const out = redactText(
    "Authorization: Bearer abc.def-ghi12345 token=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abcDEF123_- path C:\\Users\\exampleuser\\AppData\\Local",
  );
  assert.match(out, /Bearer <token>/);
  assert.ok(!out.includes("eyJhbGciOiJIUzI1NiJ9"));
  assert.match(out, /<jwt#1>/);
  assert.ok(!out.includes("exampleuser"));
  assert.match(out, /C:\\Users\\<user>/);
});

test("masks HTTP Basic auth credentials", () => {
  const out = redactText("Authorization: Basic dXNlcjpwYXNzd29yZA==");
  assert.match(out, /Basic <token>/);
  assert.ok(!out.includes("dXNlcjpwYXNzd29yZA"));
});

test("masks a gamertag without swallowing the words before it", () => {
  const out = redactText("widget refreshed for ExamplePlayer#1234");
  assert.match(out, /widget refreshed for <gamertag#1>/);
});

test("maps the same value to the same placeholder", () => {
  const { redact } = createRedactor();
  const a = redact("user@example.com");
  const b = redact("again user@example.com");
  assert.equal(a, "<email#1>");
  assert.equal(b, "again <email#1>");
});

test("redactDeep walks nested objects and arrays", () => {
  const { redactDeep } = createRedactor();
  const out = redactDeep({ msg: "to user@example.com", list: ["ip 10.0.0.1"] });
  assert.ok(!JSON.stringify(out).includes("user@example.com"));
  assert.ok(!JSON.stringify(out).includes("10.0.0.1"));
});

test("learns handles from handle fields and tags, and masks them in free text", () => {
  const r = createRedactor();
  r.learn('{"playerName":"ExamplePlayer","battleTag":"TagPlayer#1234"} seen OtherPlayer#5678');
  const out = r.redact("ExamplePlayer killed TagPlayer; TagPlayer#1234 and OtherPlayer left; ExamplePlayers stays");
  assert.ok(!/ExamplePlayer killed|TagPlayer|OtherPlayer/.test(out), out);
  assert.match(out, /^<player#1> killed <player#2>; <player#2> and <player#3> left; ExamplePlayers stays$/, "a tag and its bare name share one placeholder; a longer word is not cut");
});

test("an app's own handle keys come from the rule pack, string arrays included", () => {
  const r = createRedactor({ handleKeys: ["attacker", "matchingNames"] });
  r.learn('{"attacker":"Attacker One","victim":"NotLearned","matchingNames":["ListedA","Listed\\"B"]}');
  const out = r.redact("Attacker One vs NotLearned with ListedA and Listed\"B");
  assert.equal(out, '<player#1> vs NotLearned with <player#2> and <player#3>');
});

test("learning skips placeholders, numbers, short values and generic name keys", () => {
  const r = createRedactor();
  r.learn('{"playerName":"null","userName":"ab","nickname":"12345","displayName":"Mercy","name":"Lijiang Tower"}');
  assert.equal(r.redact("null ab 12345 Mercy Lijiang Tower"), "null ab 12345 Mercy Lijiang Tower");
});

test("handle keys match case-insensitively and ignore underscores", () => {
  const r = createRedactor();
  r.learn('{"player_name":"SnakeCase","BATTLENET_TAG":"Shouty#4321"}');
  assert.equal(r.redact("SnakeCase Shouty"), "<player#1> <player#2>");
});
