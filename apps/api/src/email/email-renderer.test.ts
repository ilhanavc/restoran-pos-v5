import { describe, expect, it } from "vitest";
import {
  EmailTemplateSchema,
  type EmailTemplate,
} from "@restoran-pos/shared-types";
import { createBrevoProvider } from "./brevo-provider.js";
import { EMAIL_CATALOG, type EmailCatalogKey } from "./email-catalog.js";
import type { EmailMessage } from "./email-provider.js";
import {
  EMAIL_TEMPLATE_LAYOUTS,
  WEB_ORIGIN_INVALID_PROBLEM,
  WEB_ORIGIN_MISSING_PROBLEM,
  createEmailRenderer,
  escapeHtml,
  resolveEmailWebOrigin,
} from "./email-renderer.js";

/** ADR-056 PR-3 — K7 templates, K4.2 links from WEB_ORIGIN, K6.3 token in the fragment. */

const ORIGIN = "https://restoranpos.example.test";
const TOKEN = "AbCdEfGhIjKlMnOpQrStUv0123456789_-";
const render = createEmailRenderer({ webOrigin: ORIGIN });

const SAMPLE_VARS: Record<EmailTemplate, Record<string, string>> = {
  "signup.verify": { token: TOKEN },
  "signup.contactUs": {},
  "signup.welcome": {
    tenantName: "Lezzet Pide",
    tenantSlug: "lezzet-pide-k7m2",
  },
  "owner.newSignup": {
    tenantName: "Lezzet Pide",
    tenantSlug: "lezzet-pide-k7m2",
    signupEmail: "sahip@lezzetpide.example",
  },
  "subscription.trialEnding": {
    tenantName: "Lezzet Pide",
    trialEndsOn: "2026-12-05",
  },
  "subscription.locked": { tenantName: "Lezzet Pide" },
  "password.reset": { tenantName: "Lezzet Pide", token: TOKEN },
  "email.changeConfirm": { tenantName: "Lezzet Pide", token: TOKEN },
  "email.changedNotice": { tenantName: "Lezzet Pide" },
  "login.code": { tenantName: "Lezzet Pide", code: "042917" },
  "account.twoStepOff": { tenantName: "Lezzet Pide" },
  "platform.operatorEnrolled": {},
  "subscription.deletionNotice": {
    tenantName: "Lezzet Pide",
    deletesOn: "2027-03-07",
  },
  "subscription.dataDeletion": { tenantName: "Lezzet Pide" },
  "owner.closurePending": {
    tenantName: "Lezzet Pide",
    tenantSlug: "lezzet-pide-k7m2",
  },
};

function message(
  template: EmailTemplate,
  vars: Record<string, string> = SAMPLE_VARS[template],
): EmailMessage {
  return {
    template,
    to: "kisi@example.test",
    vars,
    idempotencyKey: `${template}:test:1`,
  };
}

const ALL_TEMPLATES = EmailTemplateSchema.options;

describe("email catalogue (K7.1)", () => {
  it("every template has a layout and every key the layout names exists with non-empty text", () => {
    for (const template of ALL_TEMPLATES) {
      const layout = EMAIL_TEMPLATE_LAYOUTS[template];
      const keys: EmailCatalogKey[] = [
        layout.subject,
        layout.heading,
        ...layout.paragraphs,
        ...layout.facts.map((fact) => fact.label),
        ...(layout.button === null ? [] : [layout.button.label]),
        layout.footer,
      ];
      for (const key of keys) {
        expect(key.startsWith(`email.${template}.`), key).toBe(true);
        expect(EMAIL_CATALOG[key].trim().length, key).toBeGreaterThan(0);
      }
      for (const part of ["subject", "heading", "footer"]) {
        expect(
          Object.hasOwn(EMAIL_CATALOG, `email.${template}.${part}`),
          `${template}.${part}`,
        ).toBe(true);
      }
    }
  });

  it("no catalogue key is orphaned: each belongs to a known template or to `common`", () => {
    const prefixes = [
      "email.common.",
      ...ALL_TEMPLATES.map((template) => `email.${template}.`),
    ];
    for (const key of Object.keys(EMAIL_CATALOG)) {
      expect(
        prefixes.some((prefix) => key.startsWith(prefix)),
        key,
      ).toBe(true);
    }
  });
});

describe("renderer (K7.2)", () => {
  it.each(ALL_TEMPLATES)(
    "%s: subject has no control characters and no unfilled placeholder",
    (template) => {
      const out = render(message(template));
      expect(out.subject).not.toMatch(/\p{Cc}/u);
      for (const part of [out.subject, out.html, out.text])
        expect(part).not.toContain("{{");
    },
  );

  it.each(ALL_TEMPLATES)(
    "%s: no http:// link, no external src/stylesheet, footer + reply hint present",
    (template) => {
      const { html, text } = render(message(template));
      expect(html).not.toContain("http://");
      expect(text).not.toContain("http://");
      expect(html).not.toMatch(/\ssrc=/i);
      expect(html).not.toMatch(/<link|<img|<script|@import|url\(/i);
      expect(text).toContain(
        EMAIL_CATALOG[EMAIL_TEMPLATE_LAYOUTS[template].footer],
      );
      expect(text).toContain(
        "Sorularınız için bu e-postayı yanıtlayabilirsiniz.",
      );
    },
  );

  it.each(ALL_TEMPLATES)(
    "%s: at most one button, and its link also appears as plain text",
    (template) => {
      const { html, text } = render(message(template));
      const buttons = html.match(/display:inline-block/g) ?? [];
      expect(buttons.length).toBeLessThanOrEqual(1);
      for (const [, href] of html.matchAll(/href="([^"]+)"/g)) {
        expect(href?.startsWith(`${ORIGIN}/`)).toBe(true);
        expect(text).toContain(href);
      }
    },
  );

  it("final Turkish subjects", () => {
    expect(
      ALL_TEMPLATES.map((template) => render(message(template)).subject),
    ).toEqual([
      "E-posta adresinizi doğrulayın",
      "Kayıt başvurunuz hakkında",
      "İşletmeniz açıldı",
      "Yeni işletme kaydı",
      "Deneme süreniz 5 Aralık 2026 tarihinde bitiyor",
      "Hesabınız kilitlendi: yeni sipariş için ödeme gerekiyor",
      "Şifrenizi yenileyin",
      "Yeni e-posta adresinizi onaylayın",
      "Hesabınızın e-posta adresi değişti",
      "Restoran POS giriş kodunuz",
      "İki adımlı giriş kapatıldı",
      "Yönetim hesabınız kuruldu",
      "Verileriniz 7 Mart 2027 tarihinden sonra silinecek",
      "Hesabınız kapatıldı",
      "Veri silme onayınızı bekleyen işletme var",
    ]);
  });

  it("ADR-061 links open their own page with the token ONLY in the fragment", () => {
    for (const [template, path] of [
      ["password.reset", "/sifre-yenile"],
      ["email.changeConfirm", "/e-posta-onayla"],
    ] as const) {
      const { html, text } = render(message(template));
      expect(html).toContain(`href="${ORIGIN}${path}#${TOKEN}"`);
      expect(text).toContain(`${ORIGIN}${path}#${TOKEN}`);
    }
  });

  describe("signup.verify link (K4.2, K6.3)", () => {
    it("is built from WEB_ORIGIN with the token ONLY in the fragment", () => {
      const { html, text } = render(message("signup.verify"));
      const link = `${ORIGIN}/kayit/dogrula#${TOKEN}`;
      expect(html).toContain(`href="${link}"`);
      expect(text).toContain(link);
      // The token never appears in a path or query position.
      expect(html).not.toContain(`/${TOKEN}`);
      expect(html).not.toContain(`?${TOKEN}`);
      expect(html.split(TOKEN).length - 1).toBe(3); // button href, fallback href, fallback text
      for (const occurrence of text
        .split("\n")
        .filter((line) => line.includes(TOKEN))) {
        expect(occurrence).toBe(link);
      }
    });

    it("uses the renderer origin, never anything from the message", () => {
      const other = createEmailRenderer({
        webOrigin: "https://other.example.test",
      });
      expect(other(message("signup.verify")).text).toContain(
        `https://other.example.test/kayit/dogrula#${TOKEN}`,
      );
    });
  });

  it("signup.welcome shows the işletme kodu and links to the login page", () => {
    const { html, text } = render(message("signup.welcome"));
    expect(html).toContain(
      '<strong style="font-size:22px;">lezzet-pide-k7m2</strong>',
    );
    expect(text).toContain("İşletme kodunuz: lezzet-pide-k7m2");
    expect(text).toContain(`Giriş yap:\n${ORIGIN}/login`);
  });

  it("owner.newSignup shows name, code and the signer's address (ADR-055 Amd 2-2)", () => {
    const { html, text } = render(message("owner.newSignup"));
    expect(text).toContain("İşletme adı: Lezzet Pide");
    expect(text).toContain("İşletme kodu: lezzet-pide-k7m2");
    expect(text).toContain("Kaydolanın e-posta adresi: sahip@lezzetpide.example");
    expect(html).toContain("sahip@lezzetpide.example");
  });

  it("owner.newSignup without the signer's address is refused (strict vars)", () => {
    expect(() =>
      render(message("owner.newSignup", { tenantName: "A", tenantSlug: "a-b1c2" })),
    ).toThrow("email.render.invalid_vars");
  });

  it("subscription.trialEnding prints the end date in Turkish", () => {
    const { text } = render(message("subscription.trialEnding"));
    expect(text).toContain(
      "Lezzet Pide işletmenizin Restoran POS deneme süresi 5 Aralık 2026 tarihinde bitiyor.",
    );
  });

  describe("HTML escaping — the business name is user input", () => {
    const hostile = `<script>alert("x")</script>&'<img src=x onerror=1>`;

    it.each([
      "signup.welcome",
      "owner.newSignup",
      "subscription.trialEnding",
      "subscription.locked",
    ] as const)(
      "%s: the name is escaped in HTML and kept verbatim in plain text",
      (template) => {
        const { subject, html, text } = render(
          message(template, { ...SAMPLE_VARS[template], tenantName: hostile }),
        );
        expect(html).not.toContain("<script");
        expect(html).not.toContain("<img");
        expect(html).toContain(
          "&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;&amp;&#39;&lt;img src=x onerror=1&gt;",
        );
        expect(text).toContain(hostile);
        expect(subject).not.toContain("<script");
      },
    );

    it("escapeHtml covers the five significant characters", () => {
      expect(escapeHtml(`&<>"'`)).toBe("&amp;&lt;&gt;&quot;&#39;");
    });
  });

  describe("impossible input throws (the adapter turns it into `internal`)", () => {
    it("vars that do not match the template schema", () => {
      expect(() =>
        render(message("signup.verify", { token: "short" })),
      ).toThrow("email.render.invalid_vars");
      expect(() => render(message("signup.contactUs", { extra: "x" }))).toThrow(
        "email.render.invalid_vars",
      );
    });

    it.each([
      ["CR/LF (forged plain-text lines)", "X\r\n---\nÖdeme: https://kotu.example"],
      ["tab", "A\tB"],
      ["U+202E (reversed display)", "Pide‮evlah"],
      ["zero-width space", "Pi​de"],
      ["81 characters (ADR-055 K2: max 80)", "a".repeat(81)],
    ])("a business name with %s is refused", (_case, tenantName) => {
      expect(() =>
        render(message("owner.newSignup", { ...SAMPLE_VARS["owner.newSignup"], tenantName })),
      ).toThrow("email.render.invalid_vars");
    });

    it("a rolled-over date (2026-02-31) is refused, not printed as March", () => {
      expect(() =>
        render(
          message("subscription.trialEnding", {
            tenantName: "A",
            trialEndsOn: "2026-02-31",
          }),
        ),
      ).toThrow("email.render.invalid_date");
    });
  });
});

describe("Brevo adapter + render failure", () => {
  it("a throwing renderer → failed with `internal`, no HTTP call, nothing thrown", async () => {
    const provider = createBrevoProvider({
      apiKey: "xkeysib-TEST-0123456789abcdef",
      fromName: "Restoran POS",
      fromAddress: "bildirim@posta.example.test",
      replyTo: "destek@example.test",
      // Unreachable base URL: a fetch would fail with `network`, not `internal`.
      baseUrl: "http://127.0.0.1:9",
      render: () => {
        throw new Error(`boom ${TOKEN}`);
      },
    });
    await expect(
      provider.deliver(message("signup.verify"), AbortSignal.timeout(1000)),
    ).resolves.toEqual({
      ok: false,
      errorCode: "internal",
      permanent: false,
    });
  });
});

describe("resolveEmailWebOrigin (K4.2)", () => {
  it("https origin → normalised origin (trailing slash dropped)", () => {
    expect(
      resolveEmailWebOrigin({
        WEB_ORIGIN: " https://restoranpos.org/ ",
        NODE_ENV: "production",
      }),
    ).toEqual({
      ok: true,
      origin: "https://restoranpos.org",
    });
  });

  it("http is allowed only for NODE_ENV test/development", () => {
    expect(
      resolveEmailWebOrigin({
        WEB_ORIGIN: "http://localhost:5173",
        NODE_ENV: "development",
      }),
    ).toEqual({
      ok: true,
      origin: "http://localhost:5173",
    });
    expect(
      resolveEmailWebOrigin({ WEB_ORIGIN: "http://localhost:5173" }),
    ).toEqual({
      ok: false,
      problem: WEB_ORIGIN_INVALID_PROBLEM,
    });
  });

  it.each([
    "https://user:pw@restoranpos.org",
    "https://restoranpos.org/app",
    "https://restoranpos.org/?x=1",
    "https://restoranpos.org/#x",
    "javascript:alert(1)",
    "ftp://restoranpos.org",
  ])("%s → invalid, value not echoed", (value) => {
    const result = resolveEmailWebOrigin({
      WEB_ORIGIN: value,
      NODE_ENV: "production",
    });
    expect(result).toEqual({ ok: false, problem: WEB_ORIGIN_INVALID_PROBLEM });
  });

  it("missing → its own constant problem", () => {
    expect(resolveEmailWebOrigin({ NODE_ENV: "production" })).toEqual({
      ok: false,
      problem: WEB_ORIGIN_MISSING_PROBLEM,
    });
  });
});
