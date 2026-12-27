BEGIN;
CREATE TABLE IF NOT EXISTS complaint_policy (
  singleton boolean PRIMARY KEY CHECK (singleton),
  "procedureAr" varchar(2000) NOT NULL CHECK (btrim("procedureAr") <> ''),
  "procedureEn" varchar(2000) NOT NULL CHECK (btrim("procedureEn") <> ''),
  "timeframeAr" varchar(250) NOT NULL CHECK (btrim("timeframeAr") <> ''),
  "timeframeEn" varchar(250) NOT NULL CHECK (btrim("timeframeEn") <> '')
);

INSERT INTO complaint_policy (singleton, "procedureAr", "procedureEn", "timeframeAr", "timeframeEn")
VALUES (true,
  '١. نسجّل شكواك ونصدر إيصالًا برقم القيد وتاريخه.
٢. يراجع فريق خدمة العملاء التفاصيل ويتواصل معك إذا احتاج إلى معلومات إضافية.
٣. نبلغك بنتيجة المراجعة قبل إغلاق الشكوى. استخدم رقم القيد عند المتابعة مع خدمة العملاء.',
  '1. We register your complaint and issue a dated receipt with a registration number.
2. Customer service reviews the details and contacts you if more information is needed.
3. We share the outcome before closing your complaint. Use the registration number to follow up with customer service.',
  'ندرس الشكوى ونرد عليك خلال يومي عمل من تاريخ القيد.',
  'We will review your complaint and respond within two business days of registration.')
ON CONFLICT (singleton) DO NOTHING;
COMMIT;
