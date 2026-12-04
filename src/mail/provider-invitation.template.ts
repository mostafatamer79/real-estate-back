import type { ProviderDestination } from "../provider/provider-profile";

export interface ProviderInvitationEmailData {
  inviteUrl: string;
  destination: ProviderDestination;
  expiresAt: Date;
  locale?: "ar" | "en";
}

export interface ProviderActivationInvoiceEmailData {
  walletUrl: string;
  amount: number;
  description?: string;
  locale?: "ar" | "en";
}

function escapeHtml(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (character) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
      })[character]!,
  );
}

function destinationLabels(destination: ProviderDestination): {
  ar: string;
  en: string;
} {
  switch (destination) {
    case "marketing":
      return { ar: "قسم التسويق", en: "Marketing Department" };
    case "legal":
      return { ar: "القسم القانوني", en: "Legal Department" };
    case "services":
    default:
      return { ar: "الخدمات العامة", en: "General Services" };
  }
}

export function getProviderInvitationText(
  params: ProviderInvitationEmailData,
): string {
  const dest = destinationLabels(params.destination);
  const arabic = `مرحباً،

تمت دعوتك لإكمال ملف مزود الخدمة لدى الوساطة الرقمية (${dest.ar}) وإرسال طلبك للمراجعة الإدارية.
أكمل ملفك عبر الرابط التالي:
${params.inviteUrl}

هذا الرابط شخصي ومرتبط ببريدك الإلكتروني، صالح لمدة 7 أيام ويُستخدم مرة واحدة فقط. لا تشاركه مع أحد.
يخضع تفعيل الحساب لمراجعة الإدارة واستيفاء التحقق من الهوية وأي متطلبات أخرى.

الوساطة الرقمية`;

  const english = `Hello,

You have been invited to complete your Digital Brokerage service provider profile (${dest.en}) and submit your application for administrative review.
Complete your profile here:
${params.inviteUrl}

This personal link is bound to your email address, expires in 7 days, and can be used once. Do not share it.
Account activation remains subject to administrative review, identity verification, and any applicable requirements.

Digital Brokerage`;

  return params.locale === "en"
    ? `${english}\n\n${arabic}`
    : `${arabic}\n\n${english}`;
}

export function getProviderInvitationEmailTemplate(
  params: ProviderInvitationEmailData,
): string {
  const url = escapeHtml(params.inviteUrl);
  const dest = destinationLabels(params.destination);
  const isAr = params.locale !== "en";

  const arabicBlock = `<div lang="ar" dir="rtl" style="text-align:right;">
    <${isAr ? "h1" : "h2"} style="margin:0 0 14px;font-size:26px;line-height:1.5;font-weight:700;color:#0f172a;">دعوة لإكمال ملف مزود الخدمة</${isAr ? "h1" : "h2"}>
    <p style="margin:0 0 10px;font-size:16px;line-height:1.9;color:#334155;">مرحباً،</p>
    <p style="margin:0;font-size:16px;line-height:1.9;color:#334155;">تمت دعوتك للتسجيل كمزود خدمة لدى <strong style="color:#0f172a;">الوساطة الرقمية</strong> في مسار <strong style="color:#0f172a;">${escapeHtml(dest.ar)}</strong>. أكمل بيانات ملفك لإرسال الطلب إلى المراجعة الإدارية.</p>
  </div>`;

  const englishBlock = `<div lang="en" dir="ltr" style="text-align:left;">
    <${isAr ? "h2" : "h1"} style="margin:0 0 14px;font-size:24px;line-height:1.35;font-weight:700;color:#0f172a;">Invitation to complete your provider profile</${isAr ? "h2" : "h1"}>
    <p style="margin:0 0 10px;font-size:15px;line-height:1.8;color:#334155;">Hello,</p>
    <p style="margin:0;font-size:15px;line-height:1.8;color:#334155;">You are invited to complete your <strong style="color:#0f172a;">Digital Brokerage</strong> service provider profile for <strong style="color:#0f172a;">${escapeHtml(dest.en)}</strong> and submit it for administrative review.</p>
  </div>`;

  const buttonHtml = isAr
    ? `<span lang="ar" dir="rtl">إكمال ملف مزود الخدمة</span><br><span lang="en" dir="ltr" style="font-size:13px;font-weight:400;">Complete Provider Profile</span>`
    : `Complete Provider Profile<br><span lang="ar" dir="rtl" style="font-size:14px;font-weight:400;">إكمال ملف مزود الخدمة</span>`;

  return `<!doctype html>
<html lang="${isAr ? "ar" : "en"}" dir="${isAr ? "rtl" : "ltr"}" xmlns="http://www.w3.org/1999/xhtml">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light">
<title>الوساطة الرقمية — دعوة مزود خدمة / Provider Invitation</title>
</head>
<body style="margin:0;padding:0;background-color:#f1f5f9;font-family:Tahoma,Arial,Helvetica,sans-serif;color:#0f172a;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#f1f5f9;"><tr><td align="center" style="padding:36px 16px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background-color:#ffffff;border-radius:16px;overflow:hidden;border:1px solid #e2e8f0;">
<tr><td style="background-color:#0f172a;padding:26px 36px;">
  <p dir="auto" style="margin:0;font-size:20px;font-weight:700;color:#ffffff;">الوساطة الرقمية · Digital Brokerage</p>
</td></tr>
<tr><td style="padding:30px 36px 22px;">${isAr ? arabicBlock : englishBlock}</td></tr>
<tr><td style="padding:0 36px 26px;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" bgcolor="#1e3a8a" style="background-color:#1e3a8a;border-radius:10px;">
    <a href="${url}" style="display:block;padding:15px 24px;font-size:16px;line-height:1.6;font-weight:700;text-align:center;color:#ffffff;text-decoration:none;">${buttonHtml}</a>
  </td></tr></table>
  <p lang="ar" dir="rtl" style="margin:12px 0 0;font-size:12px;line-height:1.9;color:#475569;text-align:center;">رابط شخصي مرتبط ببريدك الإلكتروني · صالح لمدة 7 أيام · يُستخدم مرة واحدة</p>
  <p lang="en" dir="ltr" style="margin:2px 0 0;font-size:12px;line-height:1.8;color:#475569;text-align:center;">Personal link bound to your email · Expires in 7 days · Single-use</p>
</td></tr>
<tr><td style="padding:24px 36px;border-top:1px solid #e2e8f0;">${isAr ? englishBlock : arabicBlock}</td></tr>
<tr><td style="padding:22px 36px;background-color:#f8fafc;border-top:1px solid #e2e8f0;">
  <p lang="ar" dir="rtl" style="margin:0 0 4px;font-size:13px;line-height:1.8;color:#475569;">إذا لم يعمل الزر، انسخ الرابط وافتحه في المتصفح:</p>
  <p lang="en" dir="ltr" style="margin:0 0 10px;font-size:13px;line-height:1.8;color:#475569;">If the button does not open, copy this link into your browser:</p>
  <p dir="ltr" style="margin:0;font-size:12px;line-height:1.8;word-break:break-all;"><a href="${url}" style="color:#1e3a8a;text-decoration:underline;">${url}</a></p>
</td></tr>
<tr><td style="padding:20px 36px 28px;">
  <p lang="ar" dir="rtl" style="margin:0 0 6px;font-size:12px;line-height:1.8;color:#64748b;">لا تشارك هذا الرابط مع أحد. يخضع تفعيل الحساب للمراجعة الإدارية والتحقق من الهوية.</p>
  <p lang="en" dir="ltr" style="margin:0;font-size:12px;line-height:1.8;color:#64748b;">Do not share this link. Activation remains subject to administrative review and identity verification.</p>
</td></tr>
</table>
</td></tr></table>
</body></html>`;
}

export function getProviderActivationInvoiceText(
  params: ProviderActivationInvoiceEmailData,
): string {
  const amountText = params.amount.toFixed(2);
  const desc = params.description ? `\n${params.description}\n` : "\n";
  const arabic = `مرحباً،

تم إصدار فاتورة تفعيل حساب مزود الخدمة لدى الوساطة الرقمية بمبلغ ${amountText} ريال.${desc}
يمكنك استعراض الفاتورة وسدادها عبر المحفظة أو بوابة الدفع من خلال الرابط التالي:
${params.walletUrl}`;
  const english = `Hello,

A provider activation invoice for ${amountText} SAR has been issued on Digital Brokerage.${desc}
View and pay your invoice from your wallet invoices page:
${params.walletUrl}`;
  return params.locale === "en"
    ? `${english}\n\n${arabic}`
    : `${arabic}\n\n${english}`;
}

export function getProviderActivationInvoiceTemplate(
  params: ProviderActivationInvoiceEmailData,
): string {
  const url = escapeHtml(params.walletUrl);
  const amount = escapeHtml(params.amount.toFixed(2));
  const desc = params.description ? escapeHtml(params.description) : "";
  return `<!doctype html>
<html lang="ar" dir="rtl">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>فاتورة تفعيل مزود الخدمة / Provider Activation Invoice</title></head>
<body style="margin:0;padding:0;background-color:#f1f5f9;font-family:Tahoma,Arial,Helvetica,sans-serif;color:#0f172a;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#f1f5f9;"><tr><td align="center" style="padding:36px 16px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background-color:#ffffff;border-radius:16px;overflow:hidden;border:1px solid #e2e8f0;">
<tr><td style="background-color:#0f172a;padding:24px 36px;"><p dir="auto" style="margin:0;font-size:20px;font-weight:700;color:#ffffff;">الوساطة الرقمية · Digital Brokerage</p></td></tr>
<tr><td style="padding:28px 36px;">
  <h1 style="margin:0 0 12px;font-size:22px;color:#0f172a;">فاتورة تفعيل مزود الخدمة</h1>
  <p style="margin:0 0 10px;font-size:15px;line-height:1.8;color:#334155;">تم إصدار فاتورة تفعيل بمبلغ <strong>${amount} ريال</strong>.${desc ? ` (${desc})` : ""}</p>
  <p lang="en" dir="ltr" style="margin:14px 0 18px;font-size:14px;line-height:1.7;color:#475569;text-align:left;">An activation invoice of <strong>${amount} SAR</strong> has been issued for your provider account.</p>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" bgcolor="#1e3a8a" style="background-color:#1e3a8a;border-radius:10px;">
    <a href="${url}" style="display:block;padding:14px 22px;font-size:15px;font-weight:700;text-align:center;color:#ffffff;text-decoration:none;">الانتقال إلى فواتير المحفظة / Go to Wallet Invoices</a>
  </td></tr></table>
  <p dir="ltr" style="margin:16px 0 0;font-size:12px;word-break:break-all;"><a href="${url}" style="color:#1e3a8a;">${url}</a></p>
</td></tr>
</table>
</td></tr></table>
</body></html>`;
}
