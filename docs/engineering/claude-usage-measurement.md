# Claude Code kullanım ölçümü

Claude Code'un bu projede ne kadar kullanım tükettiğini ölçmenin iki parçası var: oturum kayıtlarından **otomatik token raporu** ve kullanım halkasından **elle kota kaydı**. Pilot (D10) bu iki kaynağa dayanır.

## 1. Otomatik token raporu

```bash
node .claude/tools/usage-report.cjs                         # oturum başına
node .claude/tools/usage-report.cjs --by branch             # dal (≈ iş / PR) başına
node .claude/tools/usage-report.cjs --since 2026-12-01      # tarih filtresi
node .claude/tools/usage-report.cjs --json                  # makine okunur
```

Kaynak `~/.claude/projects/D--restoran-pos-v5/**/*.jsonl`. Betik yalnız sayısal kullanım alanlarını, `gitBranch`, `effort`, `model` ve zaman damgasını okur. Mesaj içeriği okunmaz ve yazdırılmaz. Aynı mesajın akış parçaları bir kez sayılır.

| Sütun | Anlamı |
|---|---|
| `adım` | Ana oturumdaki model yanıtı sayısı |
| `enBüyükBağlam` | Bir adımda modelin okuduğu en büyük bağlam (token) |
| `anaOku` / `anaYaz` / `anaÇıktı` | Ana oturum: önbellekten okunan, önbelleğe yazılan, üretilen token (milyon) |
| `altAjanOku` | Alt-ajanların önbellekten okuduğu token (milyon) |
| `ekranGör` | Tarayıcı ekran görüntüsü sayısı |
| `effort` | Adımların hangi effort seviyesiyle çalıştığı |
| `kota5s` / `kotaHafta` | Elle kayıttan hesaplanan kota farkı (yalnız `--by session`) |

## 2. Elle kota kaydı

Masaüstü uygulaması durum satırı (`statusLine`) komutunu çalıştırmıyor (4–5 Aralık 2026'da iki oturumda denendi) ve kota yüzdesini diske yazmıyor. Kota yalnız giriş kutusunun altındaki **kullanım halkasından** okunabilir.

Kayıt dosyası depo dışındadır: `~/.claude/usage-log/kota.csv` (rapor ilk çalıştığında şablonu oluşturur).

```csv
tarih_saat,olay,oturum_yuzde,haftalik_yuzde,not
2026-12-05T09:00:00+03:00,acilis,12,41,
2026-12-05T11:30:00+03:00,kapanis,58,46,ADR-055 PR-2
```

- `olay`: `acilis`, `kapanis` veya `haftalik`.
- Pilotta her çalışma oturumunun başında ve sonunda iki yüzdeyi Claude'a söylemek yeterli; satırı Claude ekler.
- Pilot dışında haftada bir okuma yeterli.

## 3. Sınırlar

- **Token kota değildir.** Önbellekten okunan token'ın abonelik kotasına ağırlığı resmî olarak belgelenmemiş. Token raporu ancak oran ve karşılaştırma içindir.
- **Kota hesap geneldir.** Aynı anda başka bir Claude oturumu (başka proje, claude.ai sohbeti) çalışıyorsa fark yalnız bu oturumun değildir. Raporda `*`, aynı aralıkta bu projede başka oturum olduğunu gösterir. Başka projeleri göremez.
- **5 saatlik pencere oturum içinde sıfırlanabilir.** Raporda `↺` ile işaretlenir; o satırda yalnız haftalık fark anlamlıdır.
- **Dal ≈ iş.** `main` dalında yapılan okuma ve araştırma ayrı bir satırda toplanır.
- Kayıt biçimi Claude Code'un iç biçimidir ve sürümler arasında değişebilir. Test: `node --test .claude/tools/usage-report.test.cjs` (CI'da koşar).
