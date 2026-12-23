// The server's `error` strings are stable keys, never shown as they are.
const messages: Record<string, string> = {
	"file too large": "الملف أكبر من الحد المسموح (50 ميغابايت).",
	"not a pdf": "الملف ليس ملف PDF صالحاً.",
	"missing sha256 or filename": "بيانات الرفع ناقصة.",
	"quota exceeded": "استنفدت حصتك. تواصل مع المسؤول لزيادتها.",
	"too many jobs in progress":
		"لديك طلبات كثيرة قيد المعالجة. انتظر اكتمال أحدها ثم حاول مرة أخرى.",
	"not found": "العنصر المطلوب غير موجود.",
	"not ready": "المستند غير جاهز بعد.",
	"docx missing": "ملف التنزيل غير متوفر.",
	"document missing": "المستند غير متوفر.",
	"missing sha256, filename, or contentType": "بيانات الرفع ناقصة.",
	"invalid sha256": "تعذّر التحقق من بصمة الملف. حاول مرة أخرى.",
	"job not found": "الطلب غير موجود.",
	"upload not found — PUT to the presigned URL before starting the job":
		"لم يكتمل رفع الملف. حاول مرة أخرى.",
	"source file missing": "الملف الأصلي لم يعد محفوظاً. ارفعه من جديد.",
	"rebuild failed": "تعذّرت إعادة المحاولة. تواصل مع المسؤول.",
	"job in progress": "لا يمكن حذف طلب قيد المعالجة.",
	"invalid quota": "قيمة الحصة غير صالحة.",
	"user not found": "المستخدم غير موجود.",
	"email required": "البريد الإلكتروني مطلوب.",
	"no stored Mistral response for this job — cannot reproduce":
		"لا توجد استجابة Mistral محفوظة لهذا الطلب.",
	"no stored document.json for this job — cannot reproduce docx":
		"لا يوجد مستند محفوظ لهذا الطلب.",
	unauthorized: "انتهت جلستك. سجّل الدخول مرة أخرى.",
	forbidden: "ليست لديك صلاحية لهذا الإجراء.",
	"network error": "تعذّر الاتصال. تحقق من الشبكة وحاول مرة أخرى.",
};

// Keys that end in a detail the server fills in.
const prefixMessages: Record<string, string> = {
	"unsupported content type: ": "نوع الملف غير مدعوم.",
	"invalid status: ": "حالة الطلب لا تسمح بهذا الإجراء.",
	"reproduce failed: ": "تعذّرت إعادة الإنشاء.",
};

const FALLBACK = "حدث خطأ غير متوقع. حاول مرة أخرى.";

export function arabicError(serverError: string): string {
	if (Object.hasOwn(messages, serverError)) {
		return messages[serverError] as string;
	}
	const prefix = Object.keys(prefixMessages).find((key) =>
		serverError.startsWith(key),
	);
	return (prefix && prefixMessages[prefix]) || FALLBACK;
}
