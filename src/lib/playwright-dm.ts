// Headless-Playwright DM transport for birdclaw.
//
// Drives a real (headless) Chromium carrying the user's X session cookies
// (synced from their daily browser via agentcookie). It reads DMs the way the
// web client does, so it sees BOTH directions of every thread — including the
// user's own replies — which the OAuth (`xurl`) API misses.
//
// Two layers:
//   1. Non-encrypted DMs  -> the in-context private JSON API (cookies + csrf +
//      bearer "just work" inside the authed browser). No DOM scraping.
//   2. E2E-encrypted (XChat) threads -> require a *persistent, enrolled* profile
//      (BIRDCLAW_PW_USER_DATA_DIR, passcode entered once) and are read from the
//      decrypted DOM. Layer 2 lands in a follow-up; this file is layer 1 + the
//      context plumbing both layers share.
//
// Cookies come from env AUTH_TOKEN / CT0 (see scripts/run-with-cookies.sh).
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Effect } from "effect";
import { chromium, type BrowserContext, type Page } from "playwright";
import type {
  BirdAuthenticatedAccount,
  BirdDmConversation,
  BirdDmEvent,
  BirdDmUser,
  BirdDmsResponse,
} from "./bird";

// Public X web app bearer token (not a secret; shipped in the web client).
const WEB_BEARER =
  "Bearer AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA";

const DEFAULT_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const INBOX_STATE_URL =
  "https://x.com/i/api/1.1/dm/inbox_initial_state.json?include_conversation_info=true&dm_users=true";

interface XCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  secure: boolean;
  httpOnly: boolean;
  sameSite: "Strict" | "Lax" | "None";
}

// Read auth_token / ct0 from the agentcookie sidecar (kept fresh by the
// LaunchAgent on mac-mini). Lets the connector run unattended with no env wiring
// and no re-auth — the synced session just stays current.
function readSidecarCookies(): { authToken?: string; ct0?: string } {
  const path =
    process.env.BIRDCLAW_X_SIDECAR ??
    join(homedir(), ".agentcookie", "cookies-plain.db");
  if (!existsSync(path)) return {};
  try {
    const db = new DatabaseSync(path, { readOnly: true });
    const read = (name: string): string | undefined => {
      const row = db
        .prepare(
          "select value from cookies where host_key = '.x.com' and name = ? limit 1",
        )
        .get(name) as { value?: string } | undefined;
      return row?.value;
    };
    const authToken = read("auth_token");
    const ct0 = read("ct0");
    db.close();
    return { authToken, ct0 };
  } catch {
    return {};
  }
}

function loadXCookies(): { authToken: string; ct0: string; cookies: XCookie[] } {
  let authToken = process.env.AUTH_TOKEN ?? process.env.X_AUTH_TOKEN ?? "";
  let ct0 = process.env.CT0 ?? process.env.X_CT0 ?? "";
  if (!authToken || !ct0) {
    const sidecar = readSidecarCookies();
    authToken ||= sidecar.authToken ?? "";
    ct0 ||= sidecar.ct0 ?? "";
  }
  if (!authToken || !ct0) {
    throw new Error(
      "playwright DM mode needs X session cookies; set AUTH_TOKEN and CT0, or provide the agentcookie sidecar at ~/.agentcookie/cookies-plain.db",
    );
  }
  const cookies: XCookie[] = [];
  for (const domain of [".x.com", ".twitter.com"]) {
    cookies.push({
      name: "auth_token",
      value: authToken,
      domain,
      path: "/",
      secure: true,
      httpOnly: true,
      sameSite: "None",
    });
    cookies.push({
      name: "ct0",
      value: ct0,
      domain,
      path: "/",
      secure: true,
      httpOnly: false,
      sameSite: "Lax",
    });
  }
  return { authToken, ct0, cookies };
}

interface XContext {
  ctx: BrowserContext;
  ct0: string;
  close: () => Promise<void>;
}

async function buildContext(): Promise<XContext> {
  const { ct0, cookies } = loadXCookies();
  const headless = process.env.BIRDCLAW_PW_HEADFUL ? false : true;
  const userDataDir = process.env.BIRDCLAW_PW_USER_DATA_DIR;
  if (userDataDir) {
    // Persistent profile. With BIRDCLAW_PW_CHANNEL=chrome this runs the real
    // Google Chrome binary on a COPY of the user's profile — the only config that
    // loads full XChat history (bundled Chromium gets only partial backfill).
    const ctx = await chromium.launchPersistentContext(userDataDir, {
      headless,
      channel: process.env.BIRDCLAW_PW_CHANNEL || undefined,
      viewport: { width: 1300, height: 1000 },
    });
    await ctx.addCookies(cookies);
    return { ctx, ct0, close: () => ctx.close() };
  }
  const browser = await chromium.launch({ headless });
  const ctx = await browser.newContext({ userAgent: DEFAULT_UA });
  await ctx.addCookies(cookies);
  return { ctx, ct0, close: () => browser.close() };
}

function apiHeaders(ct0: string): Record<string, string> {
  return {
    authorization: WEB_BEARER,
    "x-csrf-token": ct0,
    "x-twitter-auth-type": "OAuth2Session",
    "x-twitter-active-user": "yes",
  };
}

// Short in-process cache so getAuthenticatedAccount + listDirectMessages within
// one sync don't each spin up a browser.
let inboxCache: { at: number; state: InboxState } | undefined;
const INBOX_CACHE_TTL_MS = 20_000;

interface InboxState {
  entries?: Array<{
    message?: {
      conversation_id?: string;
      message_data?: {
        id?: string | number;
        sender_id?: string | number;
        recipient_id?: string | number;
        text?: string;
        time?: string | number;
      };
    };
  }>;
  conversations?: Record<
    string,
    {
      conversation_id?: string;
      type?: string;
      sort_timestamp?: string | number;
      trusted?: boolean;
      participants?: Array<{ user_id?: string | number }>;
    }
  >;
  users?: Record<
    string,
    {
      id?: string | number;
      id_str?: string;
      name?: string;
      screen_name?: string;
      profile_image_url_https?: string;
    }
  >;
}

async function fetchInboxState(force = false): Promise<InboxState> {
  if (!force && inboxCache && Date.now() - inboxCache.at < INBOX_CACHE_TTL_MS) {
    return inboxCache.state;
  }
  const { ctx, ct0, close } = await buildContext();
  try {
    const res = await ctx.request.get(INBOX_STATE_URL, {
      headers: apiHeaders(ct0),
    });
    if (res.status() !== 200) {
      throw new Error(
        `inbox_initial_state returned HTTP ${res.status()} (session cookies stale or rejected)`,
      );
    }
    const body = (await res.json()) as { inbox_initial_state?: InboxState };
    const state = body.inbox_initial_state ?? {};
    inboxCache = { at: Date.now(), state };
    return state;
  } finally {
    await close();
  }
}

function msToIso(value: string | number | undefined): string | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return new Date(n).toISOString();
}

interface ParsedInbox {
  conversations: BirdDmConversation[];
  events: BirdDmEvent[];
  myId?: string;
  myUsername?: string;
}

function parseInbox(state: InboxState): ParsedInbox {
  const usersRaw = state.users ?? {};
  const users = new Map<string, BirdDmUser>();
  for (const key of Object.keys(usersRaw)) {
    const u = usersRaw[key];
    const id = String(u.id_str ?? u.id ?? key);
    users.set(id, {
      id,
      username: u.screen_name,
      name: u.name,
      profileImageUrl: u.profile_image_url_https,
    });
  }

  const convsRaw = state.conversations ?? {};
  // Resolve the local user: the participant present in every 1:1 conversation.
  const participantCounts = new Map<string, number>();
  let oneToOneCount = 0;
  for (const key of Object.keys(convsRaw)) {
    const c = convsRaw[key];
    if (c.type && c.type !== "ONE_TO_ONE") continue;
    oneToOneCount += 1;
    for (const p of c.participants ?? []) {
      const id = String(p.user_id);
      participantCounts.set(id, (participantCounts.get(id) ?? 0) + 1);
    }
  }
  let myId: string | undefined;
  for (const [id, n] of participantCounts) {
    if (oneToOneCount > 0 && n === oneToOneCount) {
      myId = id;
      break;
    }
  }
  if (!myId) {
    let best = 0;
    for (const [id, n] of participantCounts) {
      if (n > best) {
        best = n;
        myId = id;
      }
    }
  }
  const myUsername = myId ? users.get(myId)?.username : undefined;

  const events: BirdDmEvent[] = [];
  for (const entry of state.entries ?? []) {
    const m = entry.message;
    const d = m?.message_data;
    if (!m || !d || d.id === undefined) continue;
    const senderId = d.sender_id !== undefined ? String(d.sender_id) : undefined;
    events.push({
      id: String(d.id),
      conversationId: m.conversation_id ? String(m.conversation_id) : undefined,
      senderId,
      recipientId:
        d.recipient_id !== undefined ? String(d.recipient_id) : undefined,
      text: String(d.text ?? ""),
      createdAt: msToIso(d.time),
      sender: senderId ? users.get(senderId) : undefined,
    });
  }

  const latestByConv = new Map<string, BirdDmEvent>();
  for (const e of events) {
    if (!e.conversationId) continue;
    const cur = latestByConv.get(e.conversationId);
    if (!cur || Number(e.id) > Number(cur.id)) {
      latestByConv.set(e.conversationId, e);
    }
  }

  const conversations: BirdDmConversation[] = [];
  for (const key of Object.keys(convsRaw)) {
    const c = convsRaw[key];
    if (c.type && c.type !== "ONE_TO_ONE") continue;
    const convId = String(c.conversation_id ?? key);
    const participants: BirdDmUser[] = (c.participants ?? []).map((p) => {
      const id = String(p.user_id);
      return users.get(id) ?? { id };
    });
    const trusted = c.trusted !== false;
    const latest = latestByConv.get(convId);
    conversations.push({
      id: convId,
      participants,
      messages: [],
      inboxKind: trusted ? "accepted" : "request",
      isMessageRequest: !trusted,
      lastMessageAt: latest?.createdAt ?? msToIso(c.sort_timestamp),
      lastMessagePreview: latest?.text,
    });
  }

  return { conversations, events, myId, myUsername };
}

export interface ListDirectMessagesViaPlaywrightOptions {
  maxResults: number;
  inbox?: "all" | "accepted" | "requests";
  maxPages?: number;
  allPages?: boolean;
  pageDelayMs?: number;
}

async function listDirectMessagesViaPlaywright(
  options: ListDirectMessagesViaPlaywrightOptions,
): Promise<BirdDmsResponse> {
  const { maxResults, inbox = "all" } = options;
  const parsed = parseInbox(await fetchInboxState());
  let conversations = parsed.conversations;
  if (inbox === "accepted") {
    conversations = conversations.filter((c) => !c.isMessageRequest);
  } else if (inbox === "requests") {
    conversations = conversations.filter((c) => c.isMessageRequest);
  }
  conversations.sort((a, b) =>
    (b.lastMessageAt ?? "").localeCompare(a.lastMessageAt ?? ""),
  );
  if (Number.isFinite(maxResults) && maxResults > 0) {
    conversations = conversations.slice(0, maxResults);
  }
  const keep = new Set(conversations.map((c) => c.id));
  const events = parsed.events.filter(
    (e) => e.conversationId && keep.has(e.conversationId),
  );
  return { success: true, conversations, events };
}

async function getAuthenticatedPlaywrightAccount(): Promise<BirdAuthenticatedAccount> {
  const parsed = parseInbox(await fetchInboxState());
  if (!parsed.myUsername && !parsed.myId) {
    throw new Error(
      "could not resolve authenticated X account from DM inbox (no conversations?)",
    );
  }
  return { username: parsed.myUsername ?? "", id: parsed.myId };
}

// ---------------------------------------------------------------------------
// XChat (enrolled-profile) path — reads E2E-encrypted threads the API can't see.
// Engaged automatically when BIRDCLAW_PW_USER_DATA_DIR points at an enrolled,
// passcode-unlocked persistent profile. Reads DECRYPTED message text from the
// rendered client (the only place plaintext exists), with stable per-message
// UUIDs and class-based direction.
// ---------------------------------------------------------------------------

function xchatEnabled(): boolean {
  return (
    !!process.env.BIRDCLAW_PW_USER_DATA_DIR ||
    process.env.BIRDCLAW_PW_XCHAT === "1"
  );
}


// XChat shows display times ("2:16 PM", "Jun 23", "3h"), not datetimes. Turn the
// inbox row's relative label into an approximate ISO anchor so ordering holds.
function parseRelativeTime(label: string | undefined, now = Date.now()): string {
  if (!label) return new Date(now).toISOString();
  const s = label.trim();
  let m: RegExpMatchArray | null;
  if ((m = s.match(/^(\d+)\s*s$/i))) return new Date(now - +m[1] * 1000).toISOString();
  if ((m = s.match(/^(\d+)\s*m$/i))) return new Date(now - +m[1] * 60_000).toISOString();
  if ((m = s.match(/^(\d+)\s*h$/i))) return new Date(now - +m[1] * 3_600_000).toISOString();
  if ((m = s.match(/^(\d+)\s*d$/i))) return new Date(now - +m[1] * 86_400_000).toISOString();
  if ((m = s.match(/^([A-Z][a-z]{2})\s+(\d{1,2})$/))) {
    const d = new Date(`${m[1]} ${m[2]}, ${new Date(now).getFullYear()}`);
    if (!Number.isNaN(d.getTime())) {
      if (d.getTime() > now) d.setFullYear(d.getFullYear() - 1);
      return d.toISOString();
    }
  }
  if ((m = s.match(/^(\d{1,2}):(\d{2})\s?(AM|PM)$/i))) {
    const d = new Date(now);
    let h = +m[1] % 12;
    if (/pm/i.test(m[3])) h += 12;
    d.setHours(h, +m[2], 0, 0);
    if (d.getTime() > now) d.setDate(d.getDate() - 1);
    return d.toISOString();
  }
  return new Date(now).toISOString();
}

async function withXChatPage<T>(fn: (page: Page) => Promise<T>): Promise<T> {
  const { ctx, close } = await buildContext();
  try {
    const page = ctx.pages()[0] ?? (await ctx.newPage());
    return await fn(page);
  } finally {
    await close();
  }
}

interface XChatInboxItem {
  convId: string;
  name: string;
  timeText: string;
}

async function scrapeXChatInbox(
  page: Page,
  maxConvs: number,
): Promise<{ meUsername?: string; items: XChatInboxItem[] }> {
  await page.goto("https://x.com/messages", { waitUntil: "domcontentloaded" });
  await page
    .waitForSelector('[data-testid^="dm-conversation-item-"]', { timeout: 30_000 })
    .catch(() => {});
  await page.waitForTimeout(2000);
  const seen = new Map<string, XChatInboxItem>();
  let meUsername: string | undefined;
  let lastTop = -1;
  let stagnant = 0;
  // Scroll the virtualized list in small INCREMENTS so every row renders and is
  // captured. Jumping scrollTop straight to scrollHeight skips the rows between
  // jumps (virtualization unmounts them), silently dropping most of the inbox.
  for (let i = 0; i < 800 && stagnant < 8; i++) {
    const batch = await page.evaluate(() => {
      const meEl = document.querySelector('[data-testid^="UserAvatar-Container-"]');
      const me =
        meEl?.getAttribute("data-testid")?.replace("UserAvatar-Container-", "") ??
        undefined;
      const items = Array.from(
        document.querySelectorAll('[data-testid^="dm-conversation-item-"]'),
      ).map((e) => {
        const convId = (e.getAttribute("data-testid") || "").replace(
          "dm-conversation-item-",
          "",
        );
        const lines = ((e instanceof HTMLElement ? e.innerText : "") || "")
          .split("\n")
          .map((s) => s.trim())
          .filter(Boolean);
        const name = lines[0] || convId;
        const timeText =
          lines.find((l) =>
            /^\d+[smhd]$|^[A-Z][a-z]{2}\s+\d{1,2}$|^\d{1,2}:\d{2}\s?(AM|PM)$/i.test(l),
          ) || "";
        return { convId, name, timeText };
      });
      const root =
        document.querySelector('[data-testid="dm-inbox-panel"]') || document.body;
      let sc: Element = root;
      let bh = 0;
      root.querySelectorAll("div").forEach((d) => {
        if (d.scrollHeight > d.clientHeight + 40 && d.scrollHeight > bh) {
          bh = d.scrollHeight;
          sc = d;
        }
      });
      const el = sc as HTMLElement;
      el.scrollTop = el.scrollTop + Math.floor(el.clientHeight * 0.55);
      return { me, items, top: el.scrollTop };
    });
    if (batch.me) meUsername = batch.me;
    for (const it of batch.items) seen.set(it.convId, it);
    stagnant = batch.top === lastTop ? stagnant + 1 : 0;
    lastTop = batch.top;
    if (maxConvs > 0 && seen.size >= maxConvs) break;
    await page.waitForTimeout(350);
  }
  return { meUsername, items: [...seen.values()] };
}

interface XChatMessage {
  id: string;
  outbound: boolean;
  text: string;
}

async function scrapeXChatThread(
  page: Page,
  convDashId: string,
  maxMessages: number,
): Promise<XChatMessage[]> {
  await page.goto(`https://x.com/i/chat/${convDashId}`, {
    waitUntil: "domcontentloaded",
  });
  await page
    .waitForSelector('[data-testid^="message-text-"]', { timeout: 15_000 })
    .catch(() => {});
  await page.waitForTimeout(2000);
  // Threads open at the bottom (newest). Capture, then force scrollTop=0 to make
  // X lazy-load older messages at the top, accumulating by UUID across steps (the
  // list is virtualized, so a single snapshot loses everything not rendered).
  // Stagnation is keyed on message COUNT, not scroll position — a short thread
  // sits at scrollTop=0 immediately while older messages are still loading.
  // offsetTop is a stable chronological key (older rows sit higher).
  const acc = new Map<string, { id: string; outbound: boolean; text: string; key: number }>();
  let lastSize = -1;
  let stagnant = 0;
  for (let i = 0; i < 40 && stagnant < 6; i++) {
    const step = await page.evaluate(() => {
      const list =
        document.querySelector('[data-testid="dm-message-list"]') || document.body;
      const container =
        document.querySelector('[data-testid="dm-message-list-container"]') ||
        (list as HTMLElement);
      const rows = Array.from(
        list.querySelectorAll('[data-testid^="message-"]'),
      ).filter(
        (e) => !(e.getAttribute("data-testid") || "").startsWith("message-text-"),
      );
      const out = rows.map((r) => {
        const span = r.querySelector('[data-testid^="message-text-"] span[dir]');
        const te = r.querySelector('[data-testid^="message-text-"]');
        const id = (r.getAttribute("data-testid") || "").replace(/^message-/, "");
        const cls = r.getAttribute("class") || "";
        const text = (
          (span instanceof HTMLElement ? span.innerText : "") ||
          (te instanceof HTMLElement ? te.innerText : "") ||
          ""
        )
          .replace(/\n+/g, " ")
          .trim();
        return { id, outbound: cls.includes("justify-end"), text, key: (r as HTMLElement).offsetTop };
      });
      (container as HTMLElement).scrollTop = 0;
      return { out };
    });
    for (const m of step.out) if (m.text.length > 0) acc.set(m.id, m);
    stagnant = acc.size === lastSize ? stagnant + 1 : 0;
    lastSize = acc.size;
    if (maxMessages > 0 && acc.size >= maxMessages) break;
    await page.waitForTimeout(700);
  }
  return [...acc.values()]
    .sort((a, b) => a.key - b.key)
    .map(({ id, outbound, text }) => ({ id, outbound, text }));
}

async function listDirectMessagesViaXChat(
  options: ListDirectMessagesViaPlaywrightOptions,
): Promise<BirdDmsResponse> {
  const { maxResults } = options;
  const threadCap =
    Number.isFinite(maxResults) && maxResults > 0 ? maxResults : 30;
  return withXChatPage(async (page) => {
    const { meUsername, items } = await scrapeXChatInbox(page, threadCap);
    const oneToOne = items.find(
      (it) => it.convId.includes(":") && !it.convId.startsWith("g"),
    );
    const myId = oneToOne ? oneToOne.convId.split(":")[0] : undefined;
    const conversations: BirdDmConversation[] = [];
    const events: BirdDmEvent[] = [];
    for (const it of items.slice(0, threadCap)) {
      if (it.convId.startsWith("g") || !it.convId.includes(":")) continue;
      const [a, b] = it.convId.split(":");
      const meId = myId ?? a;
      const otherId = a === meId ? b : a;
      const convDash = `${meId}-${otherId}`;
      const anchor = new Date(parseRelativeTime(it.timeText)).getTime();
      let msgs: XChatMessage[] = [];
      try {
        msgs = await scrapeXChatThread(page, convDash, 100);
      } catch {
        msgs = [];
      }
      const n = msgs.length;
      msgs.forEach((msg, mi) => {
        events.push({
          id: msg.id || `${convDash}:${mi}`,
          conversationId: convDash,
          senderId: msg.outbound ? meId : otherId,
          text: msg.text,
          createdAt: new Date(anchor - (n - 1 - mi) * 1000).toISOString(),
        });
      });
      conversations.push({
        id: convDash,
        participants: [
          { id: meId, username: meUsername },
          { id: otherId, name: it.name },
        ],
        messages: [],
        inboxKind: "accepted",
        isMessageRequest: false,
        lastMessageAt: new Date(anchor).toISOString(),
        lastMessagePreview: msgs[n - 1]?.text ?? it.name,
      });
    }
    return { success: true, conversations, events };
  });
}

async function getAuthenticatedXChatAccount(): Promise<BirdAuthenticatedAccount> {
  return withXChatPage(async (page) => {
    const { meUsername, items } = await scrapeXChatInbox(page, 1);
    const oneToOne = items.find(
      (it) => it.convId.includes(":") && !it.convId.startsWith("g"),
    );
    const myId = oneToOne ? oneToOne.convId.split(":")[0] : undefined;
    if (!meUsername && !myId) {
      throw new Error("could not resolve X account from XChat inbox");
    }
    return { username: meUsername ?? "", id: myId };
  });
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

export function listDirectMessagesViaPlaywrightEffect(
  options: ListDirectMessagesViaPlaywrightOptions,
): Effect.Effect<BirdDmsResponse, Error> {
  return Effect.tryPromise({
    try: () =>
      xchatEnabled()
        ? listDirectMessagesViaXChat(options)
        : listDirectMessagesViaPlaywright(options),
    catch: toError,
  });
}

export function getAuthenticatedPlaywrightAccountEffect(): Effect.Effect<
  BirdAuthenticatedAccount,
  Error
> {
  return Effect.tryPromise({
    try: () =>
      xchatEnabled()
        ? getAuthenticatedXChatAccount()
        : getAuthenticatedPlaywrightAccount(),
    catch: toError,
  });
}
