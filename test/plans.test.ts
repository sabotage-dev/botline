// The 2026-12-12 rows-read cap: every statement on the hot paths reads only rows near its answer, never a whole table.
// The hot paths are the every-minute reconcile, the watch URL, a claiming inbox poll, thread_get, the by-id read, a file
// read, and a send into a thread with an attachment.
// D1 keeps no planner statistics, so SQLite's defaults pick each plan. Four of those plans walked every receipt or file, and
// they cost more as the tables grew. The paths below run on a metered DB in a workspace full of unrelated mail. The measure
// is D1's own meta.rows_read, the number the daily cap counts.
import { beforeEach, describe, expect, it } from "vitest";
import { pendingRings } from "../src/doorbell";
import * as files from "../src/files";
import { handleOwner } from "../src/owner";
import { signal } from "../src/signal";
import * as store from "../src/store";
import type { AgentRow, Env } from "../src/store";
import { agent, reset, send, testEnv } from "./helpers";

const env = testEnv();
const NOISE = 300; // unrelated, older messages (carol -> dave), each with a receipt and an attached file
const BOUND = 40;  // rows one statement may read when the agents involved hold a handful of messages

type Meta = { meta?: { rows_read?: number } };
/** A D1Database that records, per SQL text, the most rows one run of it read. first() runs as all(), the same rows.
 *  raw(), exec() and dump() report no rows read, so they throw, and are recorded in `unmetered` first: a caller that
 *  catches the throw (a send's ring does) must not hide a statement from the meter. */
function meteredDb(db: D1Database) {
  const most = new Map<string, number>(), unmetered: string[] = [];
  const refuse = (what: string): never => { unmetered.push(what); throw new Error(`meteredDb: ${what} is not metered`); };
  const note = (sql: string, r: Meta) => {
    const n = r.meta?.rows_read;
    if (typeof n !== "number") throw new Error("meteredDb: this D1 reports no meta.rows_read");
    most.set(sql, Math.max(most.get(sql) ?? 0, n));
  };
  type W = { sql: string; real: D1PreparedStatement };
  const wrap = (sql: string, real: D1PreparedStatement): D1PreparedStatement & W => {
    const s = { sql, real } as W & Record<string, unknown>;
    Object.assign(s, {
      bind: (...v: unknown[]) => wrap(sql, real.bind(...v)),
      first: async (col?: string) => {
        const r = await real.all<Record<string, unknown>>();
        note(sql, r);
        const row = r.results[0] ?? null;
        return col === undefined || row === null ? row : row[col];
      },
      all: async () => { const r = await real.all(); note(sql, r); return r; },
      run: async () => { const r = await real.run(); note(sql, r); return r; },
      raw: () => refuse(`raw(): ${sql}`),
    });
    return s as unknown as D1PreparedStatement & W;
  };
  const metered = {
    prepare: (sql: string) => wrap(sql, db.prepare(sql)),
    batch: async (stmts: D1PreparedStatement[]) => {
      const ws = stmts as unknown as W[], rs = await db.batch(ws.map((s) => s.real));
      rs.forEach((r, i) => note(ws[i].sql, r));
      return rs;
    },
    exec: (sql: string) => refuse(`exec(): ${sql}`),
    withSession: () => { throw new Error("meteredDb: withSession is not wrapped"); },
    dump: () => refuse("dump()"),
  } as unknown as D1Database;
  return { db: metered, most, unmetered };
}

const flat = (sql: string) => sql.replace(/\s+/g, " ").trim();
/** Receipts looked up for a list of message ids (store.ts partyView, owner.ts messages), old and new form, by the
 *  statement's top-level source: no parenthesis before FROM, so an EXISTS (... FROM receipts ...) elsewhere never matches. */
const RECEIPTS_BY_IDS = /^SELECT [^()]* FROM (json_each\(\?2\) j CROSS JOIN receipts r ON|receipts WHERE workspace_id = \?1? AND message_id IN)/;
/** The statements the 2026-12-12 fix changed (plus the watch URL's count), by a fragment the old and new text share. */
const GUARDED: Record<string, RegExp> = {
  "reconcile": /WITH pending AS/,
  "watch URL count": /MAX\(m\.created_at\) AS latest FROM receipts/,
  "party view receipts": RECEIPTS_BY_IDS,
  "attachments": /^SELECT mf\.message_id AS message_id, f\.\* FROM/,
  "file access": /^SELECT f\.\* FROM files f WHERE/,
  "send thread check": /MAX\(hop_count\) AS max_hop/,
  "attachable check": /^SELECT \* FROM files WHERE workspace_id = \?1 AND id IN/,
  "send insert with attachments": /^INSERT INTO messages .*FROM files/,
  "link insert": /^INSERT OR IGNORE INTO message_files/,
  "link update": /^UPDATE files SET expires_at = MAX/,
};
const iso = (ms: number) => new Date(Date.now() + ms).toISOString();
const TOKEN = "sig_" + "p".repeat(32);
const fid = (tag: string) => `fil_${tag.padEnd(26, "0")}`; // files.ts FILE_ID: 26 base32 characters
const BOB1 = fid("bob1"), ALICE1 = fid("alice1");
let alice: AgentRow, bob: AgentRow;

beforeEach(async () => {
  await reset();
  // alice has a doorbell (reconcile considers her) on a host no allowlist names, so nothing is ever fetched.
  alice = await agent(env, "alice", { doorbell: "generic_webhook", url: "https://hook.invalid/ring" });
  bob = await agent(env, "bob");
  await agent(env, "carol");
  await agent(env, "dave");
  const s: D1PreparedStatement[] = [
    env.DB.prepare("INSERT INTO workspaces (id, notices, created_at) VALUES ('default', 1, ?)").bind(iso(0)),
    env.DB.prepare("INSERT INTO workspace_capabilities (workspace_id, capability, enabled, updated_at) VALUES ('default', 'files', 1, ?)").bind(iso(0)),
    ...["alice", "bob"].map((a) => env.DB.prepare(
      "INSERT INTO agent_capabilities (workspace_id, agent_id, capability, granted, updated_at) VALUES ('default', ?, 'files', 1, ?)").bind(a, iso(0))),
    env.DB.prepare("INSERT INTO agent_signals (workspace_id, agent_id, token_hash, created_at) VALUES ('default', 'alice', ?, ?)")
      .bind(await store.sha256Hex(TOKEN), iso(0)),
  ];
  const file = (id: string, uploader: string) => env.DB.prepare(
    `INSERT INTO files (workspace_id, id, uploader, name, content_type, size, sha256, state, created_at, expires_at)
     VALUES ('default', ?, ?, 'n.txt', 'text/plain', 1, 'x', 'ready', ?, ?)`).bind(id, uploader, iso(-60_000), iso(86_400_000));
  for (let i = 0; i < NOISE; i++) {
    // Ids sort before every newId() (time-sortable), as older mail does in production: a scan in key order meets all of
    // it before the agents' own rows, so an EXISTS cannot stop early on a lucky first match.
    const n = String(i).padStart(4, "0"), id = `msg_00000noise${n}`, f = fid(`00000noise${n}`);
    s.push(
      env.DB.prepare(
        `INSERT INTO messages (workspace_id, id, thread_id, hop_count, from_agent, to_agents, subject, body, needs, created_at, expires_at, meta)
         VALUES ('default', ?, ?, 0, 'carol', '["dave"]', 's', 'b', 'none', ?, ?, '{}')`).bind(id, `thr_noise${i % 50}`, iso(-120_000 + i), iso(86_400_000)),
      env.DB.prepare("INSERT INTO receipts (workspace_id, message_id, agent, read_at) VALUES ('default', ?, 'dave', ?)").bind(id, i % 2 ? iso(-1000) : null),
      file(f, "carol"),
      env.DB.prepare("INSERT INTO message_files (workspace_id, message_id, file_id) VALUES ('default', ?, ?)").bind(id, f),
    );
  }
  s.push(file(BOB1, "bob"), file(ALICE1, "alice"));
  for (let i = 0; i < s.length; i += 400) await env.DB.batch(s.slice(i, i + 400));
});

describe("rows read per statement on the hot paths", () => {
  it(`stays under ${BOUND} with ${NOISE} unrelated messages, receipts and files in the workspace`, async () => {
    // bob asks alice something with a file; she has not read it yet.
    const first = await send(env, bob, { to: ["alice"], subject: "q", body: "b", needs: "reply", attachments: [BOB1] });
    const thr = first.message.thread_id, mid = first.message.id;

    const { db, most, unmetered } = meteredDb(env.DB);
    const m: Env = { ...env, DB: db };
    expect((await pendingRings(m)).map((p) => p.id)).toEqual(["alice"]);                      // the every-minute reconcile
    expect(await (await signal(m, new URL(`https://x/v1/signal?token=${TOKEN}`))).json()).toMatchObject({ unread: 1 });
    const byId = (await store.messageById(m, alice, mid)).message;                           // message_get
    expect(byId.attachments).toHaveLength(1);
    expect(byId.receipts.map((r: { agent: string }) => r.agent)).toEqual(["alice"]);
    expect((await store.thread(m, alice, thr)).messages).toHaveLength(1);                    // thread_get
    expect((await files.meta(m, alice, BOB1)).file.id).toBe(BOB1);                           // a recipient reads the file
    expect((await store.inbox(m, alice, { unread: true, since: null, surface: "rest" })).messages).toHaveLength(1);
    // alice answers in the thread with a file of her own: a recipient, not the thread's sender, so the send's membership
    // check reads her receipt (bob has no doorbell: no ring).
    expect((await send(m, alice, { to: ["bob"], thread_id: thr, reply_to: mid, subject: "a", body: "b", attachments: [ALICE1] }))
      .message.attachments).toHaveLength(1);

    // Each statement this guards was metered (a path that stopped reaching it would pass vacuously).
    expect(unmetered).toEqual([]);
    const seen = [...most.keys()].map(flat);
    expect(Object.entries(GUARDED).filter(([, re]) => !seen.some((s) => re.test(s))).map(([name]) => name)).toEqual([]);
    const over = [...most].filter(([, n]) => n > BOUND).map(([sql, n]) => `${n} rows: ${flat(sql).slice(0, 160)}`);
    expect(over).toEqual([]);
  });

  it("the owner page's receipt read stays under it too", async () => {
    await send(env, bob, { to: ["alice"], subject: "q", body: "b" });
    const { db, most, unmetered } = meteredDb(env.DB);
    const KEY = "k".repeat(40), url = new URL("https://x/v1/owner/messages?limit=1");
    const res = await handleOwner(new Request(url, { headers: { authorization: `Bearer ${KEY}` } }),
      { ...env, DB: db, OWNER_KEY: KEY }, url, url.pathname);
    const page = await res!.json<{ messages: { recipients: { agent: string }[] }[] }>();
    expect(page.messages.map((x) => x.recipients.map((r) => r.agent))).toEqual([["alice"]]);
    expect(unmetered).toEqual([]);
    // Only the receipt read: the page's own list walks the workspace newest first by design (owner-only, by hand).
    const rc = [...most].filter(([sql]) => RECEIPTS_BY_IDS.test(flat(sql)));
    expect(rc).toHaveLength(1);
    expect(rc[0][1]).toBeLessThanOrEqual(BOUND);
  });
});
