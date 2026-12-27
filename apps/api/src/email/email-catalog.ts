/**
 * ADR-056 K7.1 — server-side Turkish text catalogue for transactional email.
 *
 * Keys follow `email.<template>.<part>` (Core Directive #4). This is deliberately
 * a plain typed dictionary: the API has no i18next (ADR-056 bulgu j) and one
 * language (K7.1). `{{name}}` placeholders are filled by the renderer, which
 * HTML-escapes every value in the HTML part (K7.2).
 *
 * Content rule (K1.2): only the transaction itself — no promotion, no "new
 * feature", no other product. Texts use the polite "siz" form.
 */
export const EMAIL_CATALOG = {
  // Shared lines (every template).
  "email.common.linkFallback":
    "Düğme çalışmazsa bu bağlantıyı tarayıcınıza kopyalayın:",
  "email.common.replyHint":
    "Sorularınız için bu e-postayı yanıtlayabilirsiniz.",

  // signup.verify — ADR-055 K1.2 (link valid 24 h, single use).
  "email.signup.verify.subject": "E-posta adresinizi doğrulayın",
  "email.signup.verify.heading": "E-posta adresinizi doğrulayın",
  "email.signup.verify.intro":
    "Restoran POS'a kayıt başvurunuzu aldık. İşletmenizi açmak için aşağıdaki bağlantıya tıklayın.",
  "email.signup.verify.expiry":
    "Bağlantı 24 saat geçerlidir ve yalnız bir kez kullanılabilir.",
  "email.signup.verify.button": "E-postayı doğrula",
  "email.signup.verify.footer":
    "Bu e-postayı Restoran POS'a kayıt başvurusu yapıldığı için aldınız; siz yapmadıysanız dikkate almayın.",

  // signup.contactUs — ADR-055 K1.4 / S5 (`email_trial_used`, `ip_quota`; one text for both).
  "email.signup.contactUs.subject": "Kayıt başvurunuz hakkında",
  "email.signup.contactUs.heading": "Kayıt başvurunuz hakkında",
  "email.signup.contactUs.intro":
    "Kayıt başvurunuzu aldık. Ancak bu e-posta adresi ya da aynı internet bağlantısı ile daha önce bir deneme hesabı açıldığı için işletmenizi otomatik olarak açamadık.",
  "email.signup.contactUs.action":
    "İkinci şubeniz ya da yeni bir işletme için hesap açmak istiyorsanız bu e-postayı yanıtlayın; hesabınızı sizin için açalım.",
  "email.signup.contactUs.footer":
    "Bu e-postayı Restoran POS'a kayıt başvurusu yapıldığı için aldınız; siz yapmadıysanız dikkate almayın.",

  // signup.welcome — ADR-055 K2.1 (işletme kodu shown large).
  "email.signup.welcome.subject": "İşletmeniz açıldı",
  "email.signup.welcome.heading": "İşletmeniz açıldı",
  "email.signup.welcome.intro":
    "{{tenantName}} için Restoran POS hesabınız hazır. Ücretsiz deneme süreniz bugün başladı.",
  "email.signup.welcome.slugLabel": "İşletme kodunuz",
  "email.signup.welcome.slugHint":
    "Giriş yaparken işletme kodunuzu, e-posta adresinizi ve kayıtta belirlediğiniz şifreyi kullanın. Personeliniz de giriş yaparken bu kodu yazar. Kodu saklayın.",
  "email.signup.welcome.button": "Giriş yap",
  "email.signup.welcome.footer":
    "Bu e-postayı Restoran POS'ta işletme hesabı açıldığı için aldınız; siz yapmadıysanız dikkate almayın.",

  // owner.newSignup — ADR-055 K8.4 / S8 (to the support inbox, S6).
  "email.owner.newSignup.subject": "Yeni işletme kaydı",
  "email.owner.newSignup.heading": "Yeni bir işletme kaydoldu",
  "email.owner.newSignup.intro":
    "Deneme süresi başladı.",
  "email.owner.newSignup.nameLabel": "İşletme adı",
  "email.owner.newSignup.slugLabel": "İşletme kodu",
  // ADR-055 Amd 2-2 — same-day contact for setup/support.
  "email.owner.newSignup.emailLabel": "Kaydolanın e-posta adresi",
  "email.owner.newSignup.footer":
    "Bu e-postayı yeni kayıt bildirimleri bu adrese geldiği için aldınız.",

  // subscription.trialEnding — ADR-056 S5 (3 days before, admin accounts only).
  "email.subscription.trialEnding.subject":
    "Deneme süreniz {{trialEndsOn}} tarihinde bitiyor",
  "email.subscription.trialEnding.heading": "Deneme süreniz bitiyor",
  "email.subscription.trialEnding.intro":
    "{{tenantName}} işletmenizin Restoran POS deneme süresi {{trialEndsOn}} tarihinde bitiyor.",
  "email.subscription.trialEnding.effect":
    "Deneme bitince hesabınız sabaha karşı, 04.00-07.00 arasında kilitlenir. O saatte açık adisyonunuz varsa kilit bir gece ertelenir; ertesi gece açık adisyon olsa da kilitlenir. Kilitli hesapta yeni sipariş alınamaz ve ayarlar değiştirilemez; geçmiş siparişlere ve raporlara bakabilir, açık adisyonlarınızı kapatabilirsiniz.",
  "email.subscription.trialEnding.action":
    "Kesintisiz devam etmek için bu e-postayı yanıtlayın; ödeme için size dönelim.",
  "email.subscription.trialEnding.footer":
    "Bu e-postayı Restoran POS'ta bir işletmenin yöneticisi olduğunuz için aldınız.",

  // subscription.locked — ADR-056 S5 (lock morning, admin accounts only).
  "email.subscription.locked.subject":
    "Hesabınız kilitlendi: yeni sipariş için ödeme gerekiyor",
  "email.subscription.locked.heading": "Hesabınız kilitlendi",
  "email.subscription.locked.intro":
    "{{tenantName}} işletmenizin Restoran POS deneme süresi doldu.",
  "email.subscription.locked.effect":
    "Geçmiş siparişlere ve raporlara bakabilir, raporları indirebilir, açık adisyonlarınızı kapatabilirsiniz. Yeni sipariş almak ve ayarları değiştirmek için ödeme gerekiyor.",
  "email.subscription.locked.action":
    "Hesabınızın yeniden açılması için bu e-postayı yanıtlayın; size dönelim.",
  "email.subscription.locked.footer":
    "Bu e-postayı Restoran POS'ta bir işletmenin yöneticisi olduğunuz için aldınız.",

  // password.reset — ADR-061 K2.3 (link valid 1 h, single use, sent on request only).
  "email.password.reset.subject": "Şifrenizi yenileyin",
  "email.password.reset.heading": "Şifrenizi yenileyin",
  "email.password.reset.intro":
    "{{tenantName}} işletmesindeki Restoran POS hesabınız için şifre yenileme isteği aldık. Yeni şifrenizi belirlemek için aşağıdaki bağlantıya tıklayın.",
  "email.password.reset.expiry":
    "Bağlantı 1 saat geçerlidir ve yalnız bir kez kullanılabilir. Yeni bir bağlantı isterseniz bu bağlantı geçersiz olur.",
  "email.password.reset.button": "Yeni şifre belirle",
  "email.password.reset.footer":
    "Bu isteği siz yapmadıysanız bu e-postayı dikkate almayın; şifreniz değişmez.",

  // email.changeConfirm — ADR-061 K3.3 (to the NEW address, link valid 24 h).
  "email.email.changeConfirm.subject": "Yeni e-posta adresinizi onaylayın",
  "email.email.changeConfirm.heading": "Yeni e-posta adresinizi onaylayın",
  "email.email.changeConfirm.intro":
    "{{tenantName}} işletmesindeki Restoran POS hesabınızın e-posta adresini bu adresle değiştirme isteği aldık. Değişikliği tamamlamak için aşağıdaki bağlantıya tıklayın.",
  "email.email.changeConfirm.effect":
    "Bağlantı 24 saat geçerlidir. Onayladığınızda açık oturumlarınız kapanır ve bundan sonra bu adresle giriş yaparsınız. Onaylayana kadar eski adresiniz geçerlidir.",
  "email.email.changeConfirm.button": "Adresi onayla",
  "email.email.changeConfirm.footer":
    "Bu değişikliği siz istemediyseniz bu e-postayı dikkate almayın; hiçbir şey değişmez.",

  // email.changedNotice — ADR-061 K3.4 (to the OLD address, after the change).
  "email.email.changedNotice.subject": "Hesabınızın e-posta adresi değişti",
  "email.email.changedNotice.heading": "Hesabınızın e-posta adresi değişti",
  "email.email.changedNotice.intro":
    "{{tenantName}} işletmesindeki Restoran POS hesabınızın e-posta adresi değiştirildi. Artık bu adresle giriş yapılamaz.",
  "email.email.changedNotice.action":
    "Bu değişikliği siz yapmadıysanız hemen bu e-postayı yanıtlayın.",
  "email.email.changedNotice.footer":
    "Bu e-postayı, hesabınızın önceki e-posta adresi bu olduğu için aldınız.",

  // login.code — ADR-062 K2.2 (6 digits, 10 minutes; also proves the mailbox when switching on).
  "email.login.code.subject": "Restoran POS giriş kodunuz",
  "email.login.code.heading": "Giriş kodunuz",
  "email.login.code.intro":
    "{{tenantName}} işletmesindeki Restoran POS hesabınız için istenen kod aşağıdadır. Kod 10 dakika geçerlidir ve yalnız bir kez kullanılabilir.",
  "email.login.code.codeLabel": "Kod",
  "email.login.code.warning":
    "Bu kodu kimseyle paylaşmayın. Kodu siz istemediyseniz şifrenizi bilen biri hesabınıza girmeye çalışıyor olabilir; şifrenizi hemen değiştirin.",
  "email.login.code.footer":
    "Bu e-postayı, hesabınız için iki adımlı giriş kodu istendiği için aldınız.",

  // account.twoStepOff — ADR-062 K6 (another admin or support switched it off).
  "email.account.twoStepOff.subject": "İki adımlı giriş kapatıldı",
  "email.account.twoStepOff.heading": "İki adımlı giriş kapatıldı",
  "email.account.twoStepOff.intro":
    "{{tenantName}} işletmesindeki Restoran POS hesabınızın iki adımlı girişi başka bir yönetici ya da destek ekibimiz tarafından kapatıldı. Artık girişte yalnız şifreniz sorulacak.",
  "email.account.twoStepOff.action":
    "Bundan haberiniz yoksa şifrenizi değiştirin ve bu e-postayı yanıtlayın.",
  "email.account.twoStepOff.footer":
    "Bu e-postayı, hesabınızın güvenlik ayarı değiştiği için aldınız.",

  // platform.operatorEnrolled — ADR-065 K1.3 (to the platform operator, after set-up).
  "email.platform.operatorEnrolled.subject": "Yönetim hesabınız kuruldu",
  "email.platform.operatorEnrolled.heading": "Yönetim hesabınız kuruldu",
  "email.platform.operatorEnrolled.intro":
    "Restoran POS yönetim ekranı için şifreniz ve doğrulama uygulamanız az önce tanımlandı.",
  "email.platform.operatorEnrolled.action":
    "Siz yapmadıysanız hemen teknik yardımcınızdan hesabı sunucudan sıfırlamasını isteyin. Bu hesapla müşterilerin abonelik süreleri değiştirilebilir.",
  "email.platform.operatorEnrolled.footer":
    "Bu e-postayı, yönetim hesabı bu adrese açıldığı için aldınız.",

  // subscription.deletionNotice — ADR-066 K2.2 (30 and 7 days ahead, admin accounts only).
  // "tarihinden sonra": the owner approves every deletion, it never happens on the day itself.
  "email.subscription.deletionNotice.subject":
    "Verileriniz {{deletesOn}} tarihinden sonra silinecek",
  "email.subscription.deletionNotice.heading": "Verileriniz silinecek",
  "email.subscription.deletionNotice.intro":
    "{{tenantName}} işletmenizin Restoran POS hesabı kilitli. Hesap yeniden açılmazsa verileriniz {{deletesOn}} tarihinden sonra kalıcı olarak silinecek.",
  "email.subscription.deletionNotice.effect":
    "Siparişleriniz, ödeme kayıtlarınız, müşterileriniz, menünüz, personel hesaplarınız ve ayarlarınız silinir; silindikten sonra geri getirilemez. Şifreli yedeklerdeki kopyalar da en geç 180 gün içinde silinir.",
  "email.subscription.deletionNotice.download":
    "Silinmeden önce bütün verilerinizi Excel dosyası olarak indirebilirsiniz: yönetici hesabıyla giriş yapın, Ayarlar sayfasında \"Verilerimi indir\" bölümünü açın. Hesap kilitliyken de indirebilirsiniz.",
  "email.subscription.deletionNotice.action":
    "Hesabınızı yeniden açmak isterseniz bu e-postayı yanıtlayın; ödeme için size dönelim. Hesabınız yeniden açılırsa verileriniz silinmez.",
  "email.subscription.deletionNotice.button": "Giriş yap",
  "email.subscription.deletionNotice.footer":
    "Bu e-postayı Restoran POS'ta bir işletmenin yöneticisi olduğunuz için aldınız.",

  // subscription.dataDeletion — ADR-066 K2.5 (the day the account is closed, admin accounts only).
  "email.subscription.dataDeletion.subject": "Hesabınız kapatıldı",
  "email.subscription.dataDeletion.heading": "Hesabınız kapatıldı",
  "email.subscription.dataDeletion.intro":
    "{{tenantName}} işletmenizin Restoran POS hesabı kapatıldı. Artık giriş yapılamaz.",
  "email.subscription.dataDeletion.effect":
    "Verileriniz en erken 24 saat sonra kalıcı olarak silinir ve geri getirilemez. Şifreli yedeklerdeki kopyalar da en geç 180 gün içinde silinir.",
  "email.subscription.dataDeletion.action":
    "Bir yanlışlık olduğunu düşünüyorsanız hemen bu e-postayı yanıtlayın.",
  "email.subscription.dataDeletion.footer":
    "Bu e-postayı Restoran POS'ta bir işletmenin yöneticisi olduğunuz için aldınız.",

  // owner.closurePending — ADR-066 K6 (to the support inbox; repeated weekly until decided).
  "email.owner.closurePending.subject": "Veri silme onayınızı bekleyen işletme var",
  "email.owner.closurePending.heading": "Onayınızı bekleyen bir silme var",
  "email.owner.closurePending.intro":
    "Aşağıdaki işletmenin hesabı kilitli, iki uyarı yapıldı ve saklama süresi doldu. Siz onaylamadan hiçbir veri silinmez.",
  "email.owner.closurePending.action":
    "Silmeyi onaylamak ya da bekletmek için teknik yardımcınıza bu iletiyi gösterin. Silinen veri geri getirilemez. Karar verilene kadar haftada bir hatırlatılır.",
  "email.owner.closurePending.nameLabel": "İşletme adı",
  "email.owner.closurePending.slugLabel": "İşletme kodu",
  "email.owner.closurePending.footer":
    "Bu e-postayı, veri silme bildirimleri bu adrese geldiği için aldınız.",
} as const satisfies Record<string, string>;

export type EmailCatalogKey = keyof typeof EMAIL_CATALOG;
