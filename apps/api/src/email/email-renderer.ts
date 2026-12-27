/**
 * ADR-056 K7 — catalogue-backed template renderer (PR-3).
 *
 * - Plain text + simple HTML (K7.2): one column, system font, inline styles only,
 *   no external image / font / stylesheet, at most one button whose link is also
 *   printed as plain text.
 * - Every interpolated value AND every catalogue literal is HTML-escaped in the
 *   HTML part (the business name is user input).
 * - Links are built here from `WEB_ORIGIN` (K4.2, bulgu e) — never from a request
 *   `Host`. A link token only ever travels in the URL fragment (K6.3): the
 *   fragment never reaches the server, Nginx logs or `Referer`, and the page
 *   consumes it with a POST so link scanners cannot use it up.
 *
 * The renderer throws on an impossible input (wrong vars, unknown placeholder);
 * the Brevo adapter turns that into a `failed` delivery with `internal` — it never
 * reaches the queue as an exception.
 */
import {
  EmailTemplateVarsSchemas,
  type EmailTemplate,
} from "@restoran-pos/shared-types";
import { EMAIL_CATALOG, type EmailCatalogKey } from "./email-catalog.js";
import type {
  EmailMessage,
  EmailRenderer,
  RenderedEmail,
} from "./email-provider.js";

/** One labelled value shown large (e.g. the işletme kodu, K2.1). */
interface TemplateFact {
  readonly label: EmailCatalogKey;
  /** Name of the value in the render context (`{{name}}`-style, without braces). */
  readonly value: string;
}

interface TemplateButton {
  readonly label: EmailCatalogKey;
  readonly link: (
    vars: Readonly<Record<string, string>>,
    origin: string,
  ) => string;
}

/** The fixed shape of one template; every key it names must exist in the catalogue. */
export interface TemplateLayout {
  readonly subject: EmailCatalogKey;
  readonly heading: EmailCatalogKey;
  readonly paragraphs: readonly EmailCatalogKey[];
  readonly facts: readonly TemplateFact[];
  readonly button: TemplateButton | null;
  readonly footer: EmailCatalogKey;
}

export interface EmailRendererOptions {
  /** Normalised origin (`https://host[:port]`, no path) — see `resolveEmailWebOrigin`. */
  readonly webOrigin: string;
}

export type WebOriginResult =
  | { readonly ok: true; readonly origin: string }
  | { readonly ok: false; readonly problem: string };

/** ADR-055 K1.2 — the verification page; the token rides in the fragment only. */
export const SIGNUP_VERIFY_PATH = "/kayit/dogrula";
/** Web login page (`apps/web/src/router.tsx`). */
export const LOGIN_PATH = "/login";
/** ADR-061 K6 — the token rides in the fragment only, like the signup link. */
export const PASSWORD_RESET_PATH = "/sifre-yenile";
export const EMAIL_CHANGE_CONFIRM_PATH = "/e-posta-onayla";

export const WEB_ORIGIN_MISSING_PROBLEM =
  "WEB_ORIGIN yok — e-posta bağlantıları kurulamaz, e-posta kapalı (ADR-056 K4.2)";
export const WEB_ORIGIN_INVALID_PROBLEM =
  "WEB_ORIGIN geçersiz (https://alan-adı bekleniyor; yol, kullanıcı, sorgu yok) — e-posta kapalı (ADR-056 K4.2)";

export const EMAIL_TEMPLATE_LAYOUTS: Readonly<
  Record<EmailTemplate, TemplateLayout>
> = {
  "signup.verify": {
    subject: "email.signup.verify.subject",
    heading: "email.signup.verify.heading",
    paragraphs: ["email.signup.verify.intro", "email.signup.verify.expiry"],
    facts: [],
    button: {
      label: "email.signup.verify.button",
      link: (vars, origin) =>
        `${origin}${SIGNUP_VERIFY_PATH}#${requireVar(vars, "token")}`,
    },
    footer: "email.signup.verify.footer",
  },
  "signup.contactUs": {
    subject: "email.signup.contactUs.subject",
    heading: "email.signup.contactUs.heading",
    paragraphs: [
      "email.signup.contactUs.intro",
      "email.signup.contactUs.action",
    ],
    facts: [],
    button: null,
    footer: "email.signup.contactUs.footer",
  },
  "signup.welcome": {
    subject: "email.signup.welcome.subject",
    heading: "email.signup.welcome.heading",
    paragraphs: ["email.signup.welcome.intro"],
    facts: [{ label: "email.signup.welcome.slugLabel", value: "tenantSlug" }],
    button: {
      label: "email.signup.welcome.button",
      link: (_vars, origin) => `${origin}${LOGIN_PATH}`,
    },
    footer: "email.signup.welcome.footer",
  },
  "owner.newSignup": {
    subject: "email.owner.newSignup.subject",
    heading: "email.owner.newSignup.heading",
    paragraphs: ["email.owner.newSignup.intro"],
    facts: [
      { label: "email.owner.newSignup.nameLabel", value: "tenantName" },
      { label: "email.owner.newSignup.slugLabel", value: "tenantSlug" },
      // ADR-055 Amd 2-2 — escaped like every fact (renderHtml).
      { label: "email.owner.newSignup.emailLabel", value: "signupEmail" },
    ],
    button: null,
    footer: "email.owner.newSignup.footer",
  },
  "subscription.trialEnding": {
    subject: "email.subscription.trialEnding.subject",
    heading: "email.subscription.trialEnding.heading",
    paragraphs: [
      "email.subscription.trialEnding.intro",
      "email.subscription.trialEnding.effect",
      "email.subscription.trialEnding.action",
    ],
    facts: [],
    button: null,
    footer: "email.subscription.trialEnding.footer",
  },
  "subscription.locked": {
    subject: "email.subscription.locked.subject",
    heading: "email.subscription.locked.heading",
    paragraphs: [
      "email.subscription.locked.intro",
      "email.subscription.locked.effect",
      "email.subscription.locked.action",
    ],
    facts: [],
    button: null,
    footer: "email.subscription.locked.footer",
  },
  "password.reset": {
    subject: "email.password.reset.subject",
    heading: "email.password.reset.heading",
    paragraphs: ["email.password.reset.intro", "email.password.reset.expiry"],
    facts: [],
    button: {
      label: "email.password.reset.button",
      link: (vars, origin) =>
        `${origin}${PASSWORD_RESET_PATH}#${requireVar(vars, "token")}`,
    },
    footer: "email.password.reset.footer",
  },
  "email.changeConfirm": {
    subject: "email.email.changeConfirm.subject",
    heading: "email.email.changeConfirm.heading",
    paragraphs: [
      "email.email.changeConfirm.intro",
      "email.email.changeConfirm.effect",
    ],
    facts: [],
    button: {
      label: "email.email.changeConfirm.button",
      link: (vars, origin) =>
        `${origin}${EMAIL_CHANGE_CONFIRM_PATH}#${requireVar(vars, "token")}`,
    },
    footer: "email.email.changeConfirm.footer",
  },
  "email.changedNotice": {
    subject: "email.email.changedNotice.subject",
    heading: "email.email.changedNotice.heading",
    paragraphs: [
      "email.email.changedNotice.intro",
      "email.email.changedNotice.action",
    ],
    facts: [],
    button: null,
    footer: "email.email.changedNotice.footer",
  },
  "login.code": {
    subject: "email.login.code.subject",
    heading: "email.login.code.heading",
    paragraphs: ["email.login.code.intro"],
    facts: [{ label: "email.login.code.codeLabel", value: "code" }],
    button: null,
    footer: "email.login.code.footer",
  },
  "account.twoStepOff": {
    subject: "email.account.twoStepOff.subject",
    heading: "email.account.twoStepOff.heading",
    paragraphs: [
      "email.account.twoStepOff.intro",
      "email.account.twoStepOff.action",
    ],
    facts: [],
    button: null,
    footer: "email.account.twoStepOff.footer",
  },
  "platform.operatorEnrolled": {
    subject: "email.platform.operatorEnrolled.subject",
    heading: "email.platform.operatorEnrolled.heading",
    paragraphs: [
      "email.platform.operatorEnrolled.intro",
      "email.platform.operatorEnrolled.action",
    ],
    facts: [],
    button: null,
    footer: "email.platform.operatorEnrolled.footer",
  },
  "subscription.deletionNotice": {
    subject: "email.subscription.deletionNotice.subject",
    heading: "email.subscription.deletionNotice.heading",
    paragraphs: [
      "email.subscription.deletionNotice.intro",
      "email.subscription.deletionNotice.effect",
      "email.subscription.deletionNotice.download",
      "email.subscription.deletionNotice.action",
    ],
    facts: [],
    button: {
      label: "email.subscription.deletionNotice.button",
      link: (_vars, origin) => `${origin}${LOGIN_PATH}`,
    },
    footer: "email.subscription.deletionNotice.footer",
  },
  "subscription.dataDeletion": {
    subject: "email.subscription.dataDeletion.subject",
    heading: "email.subscription.dataDeletion.heading",
    paragraphs: [
      "email.subscription.dataDeletion.intro",
      "email.subscription.dataDeletion.effect",
      "email.subscription.dataDeletion.action",
    ],
    facts: [],
    button: null,
    footer: "email.subscription.dataDeletion.footer",
  },
  "owner.closurePending": {
    subject: "email.owner.closurePending.subject",
    heading: "email.owner.closurePending.heading",
    paragraphs: ["email.owner.closurePending.intro", "email.owner.closurePending.action"],
    facts: [
      { label: "email.owner.closurePending.nameLabel", value: "tenantName" },
      { label: "email.owner.closurePending.slugLabel", value: "tenantSlug" },
    ],
    button: null,
    footer: "email.owner.closurePending.footer",
  },
};

/** The line under a fact: what the business code is for, what to do about an unasked code. */
const FACT_HINTS: Partial<Record<EmailCatalogKey, EmailCatalogKey>> = {
  "email.signup.welcome.slugLabel": "email.signup.welcome.slugHint",
  "email.login.code.codeLabel": "email.login.code.warning",
};

const PLACEHOLDER = /\{\{([A-Za-z]+)\}\}/g;
/** Vars that arrive as `YYYY-MM-DD` and are shown as "5 Aralık 2026". */
const DATE_VALUES = ["trialEndsOn", "deletesOn"] as const;
const CONTROL_CHARS = /\p{Cc}/gu;
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TR_LONG_DATE = new Intl.DateTimeFormat("tr-TR", {
  day: "numeric",
  month: "long",
  year: "numeric",
  timeZone: "UTC",
});

/**
 * K4.2 — `WEB_ORIGIN` → normalised origin. `https` only, except `http` when
 * `NODE_ENV` is `test`/`development` (positive allowlist, same rule as `fake`).
 * Problem lines are constant: the raw value is never echoed.
 */
export function resolveEmailWebOrigin(
  env: Readonly<Record<string, string | undefined>>,
): WebOriginResult {
  const raw = env["WEB_ORIGIN"]?.trim() ?? "";
  if (raw.length === 0)
    return { ok: false, problem: WEB_ORIGIN_MISSING_PROBLEM };
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, problem: WEB_ORIGIN_INVALID_PROBLEM };
  }
  const isDev = env["NODE_ENV"] === "test" || env["NODE_ENV"] === "development";
  const isAllowedScheme =
    url.protocol === "https:" || (isDev && url.protocol === "http:");
  const isBareOrigin =
    url.username === "" &&
    url.password === "" &&
    url.search === "" &&
    url.hash === "" &&
    url.pathname === "/";
  if (!isAllowedScheme || !isBareOrigin)
    return { ok: false, problem: WEB_ORIGIN_INVALID_PROBLEM };
  return { ok: true, origin: url.origin };
}

/** Builds the `EmailRenderer` the Brevo adapter calls for every message. */
export function createEmailRenderer(
  options: EmailRendererOptions,
): EmailRenderer {
  return (message) => renderEmail(message, options.webOrigin);
}

function renderEmail(message: EmailMessage, origin: string): RenderedEmail {
  const parsed = EmailTemplateVarsSchemas[message.template].safeParse(
    message.vars,
  );
  if (!parsed.success) throw new Error("email.render.invalid_vars");
  const vars: Readonly<Record<string, string>> = parsed.data;
  const values = buildValues(vars);
  const layout = EMAIL_TEMPLATE_LAYOUTS[message.template];
  const link = layout.button === null ? null : layout.button.link(vars, origin);

  // Subjects never carry user input, but control characters are removed anyway
  // (header injection, K7.2); the adapter refuses any that slip through.
  const subject = fill(layout.subject, values, identity).replace(
    CONTROL_CHARS,
    "",
  );
  return {
    subject,
    html: renderHtml(layout, values, link, subject),
    text: renderText(layout, values, link),
  };
}

/** Template vars plus derived display values (e.g. `trialEndsOn` → "5 Aralık 2026"). */
function buildValues(
  vars: Readonly<Record<string, string>>,
): Readonly<Record<string, string>> {
  // Second line of defence behind the zod schema: no control/format characters
  // (CR/LF, U+202E, zero-width…) reach either the HTML or the plain-text part.
  const cleaned: Record<string, string> = {};
  for (const [key, value] of Object.entries(vars)) {
    cleaned[key] = value.replace(/[\p{Cc}\p{Cf}]/gu, "");
  }
  for (const name of DATE_VALUES) {
    const date = cleaned[name];
    if (date !== undefined) cleaned[name] = formatTrDate(date);
  }
  return cleaned;
}

function formatTrDate(isoDate: string): string {
  const match = ISO_DATE.exec(isoDate);
  if (match === null) throw new Error("email.render.invalid_date");
  const [, year, month, day] = match.map(Number);
  if (year === undefined || month === undefined || day === undefined)
    throw new Error("email.render.invalid_date");
  const date = new Date(Date.UTC(year, month - 1, day));
  // Reject a rolled-over date such as 2026-02-31 instead of printing 3 Mart.
  if (date.toISOString().slice(0, 10) !== isoDate)
    throw new Error("email.render.invalid_date");
  return TR_LONG_DATE.format(date);
}

function renderHtml(
  layout: TemplateLayout,
  values: Readonly<Record<string, string>>,
  link: string | null,
  subject: string,
): string {
  const parts: string[] = [
    `<h1 style="font-size:20px;line-height:1.3;margin:0 0 16px;">${fill(layout.heading, values, escapeHtml)}</h1>`,
  ];
  for (const key of layout.paragraphs)
    parts.push(
      `<p style="margin:0 0 16px;">${fill(key, values, escapeHtml)}</p>`,
    );
  for (const fact of layout.facts) {
    parts.push(
      `<p style="margin:0 0 16px;">${fill(fact.label, values, escapeHtml)}<br>` +
        `<strong style="font-size:22px;">${escapeHtml(requireVar(values, fact.value))}</strong></p>`,
    );
    const hint = FACT_HINTS[fact.label];
    if (hint !== undefined)
      parts.push(
        `<p style="margin:0 0 16px;">${fill(hint, values, escapeHtml)}</p>`,
      );
  }
  if (layout.button !== null && link !== null) {
    const href = escapeHtml(link);
    parts.push(
      `<p style="margin:24px 0;"><a href="${href}" style="display:inline-block;background:#1d4ed8;color:#ffffff;` +
        `text-decoration:none;padding:12px 20px;border-radius:6px;font-weight:600;">` +
        `${fill(layout.button.label, values, escapeHtml)}</a></p>`,
      `<p style="margin:0 0 16px;font-size:14px;color:#444444;">${fill("email.common.linkFallback", values, escapeHtml)}<br>` +
        `<a href="${href}" style="color:#1d4ed8;word-break:break-all;">${href}</a></p>`,
    );
  }
  parts.push(
    '<hr style="border:none;border-top:1px solid #dddddd;margin:24px 0 16px;">',
    `<p style="margin:0 0 8px;font-size:13px;color:#444444;">${fill(layout.footer, values, escapeHtml)}</p>`,
    `<p style="margin:0;font-size:13px;color:#444444;">${fill("email.common.replyHint", values, escapeHtml)}</p>`,
  );
  return (
    '<!DOCTYPE html><html lang="tr"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    `<title>${escapeHtml(subject)}</title></head>` +
    '<body style="margin:0;padding:0;background:#ffffff;">' +
    '<div style="max-width:560px;margin:0 auto;padding:24px 16px;' +
    "font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;" +
    'font-size:16px;line-height:1.5;color:#1a1a1a;">' +
    parts.join("") +
    "</div></body></html>"
  );
}

function renderText(
  layout: TemplateLayout,
  values: Readonly<Record<string, string>>,
  link: string | null,
): string {
  const blocks: string[] = [fill(layout.heading, values, identity)];
  for (const key of layout.paragraphs) blocks.push(fill(key, values, identity));
  for (const fact of layout.facts) {
    blocks.push(
      `${fill(fact.label, values, identity)}: ${requireVar(values, fact.value)}`,
    );
    const hint = FACT_HINTS[fact.label];
    if (hint !== undefined) blocks.push(fill(hint, values, identity));
  }
  if (layout.button !== null && link !== null) {
    blocks.push(`${fill(layout.button.label, values, identity)}:\n${link}`);
  }
  blocks.push(
    `---\n${fill(layout.footer, values, identity)}\n${fill("email.common.replyHint", values, identity)}`,
  );
  return `${blocks.join("\n\n")}\n`;
}

/**
 * Fills `{{name}}` placeholders. `escape` is applied to the catalogue literal and
 * to each value separately, so neither can open markup in the HTML part.
 */
function fill(
  key: EmailCatalogKey,
  values: Readonly<Record<string, string>>,
  escape: (s: string) => string,
): string {
  const text: string = EMAIL_CATALOG[key];
  let out = "";
  let last = 0;
  for (const match of text.matchAll(PLACEHOLDER)) {
    const name = match[1] ?? "";
    out +=
      escape(text.slice(last, match.index)) + escape(requireVar(values, name));
    last = match.index + match[0].length;
  }
  return out + escape(text.slice(last));
}

function requireVar(
  values: Readonly<Record<string, string>>,
  name: string,
): string {
  const value = values[name];
  if (value === undefined) throw new Error("email.render.missing_var");
  return value;
}

/** HTML text/attribute escaping for the five significant characters. */
export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function identity(value: string): string {
  return value;
}
