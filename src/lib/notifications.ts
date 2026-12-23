import { initializeApp } from "firebase/app";
import {
	deleteToken,
	getMessaging,
	getToken,
	isSupported,
} from "firebase/messaging";

const firebaseConfig = {
	apiKey: import.meta.env.VITE_FIREBASE_API_KEY,
	projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID,
	messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID,
	appId: import.meta.env.VITE_FIREBASE_APP_ID,
};

const vapidKey = import.meta.env.VITE_FIREBASE_VAPID_KEY;

const DISABLE_TIMEOUT_MS = 3000;

/** This browser's FCM token. Call only once permission has been granted. */
async function currentToken() {
	const registration = await navigator.serviceWorker.register(
		"/firebase-messaging-sw.js",
	);
	const messaging = getMessaging(initializeApp(firebaseConfig));
	const token = await getToken(messaging, {
		vapidKey,
		serviceWorkerRegistration: registration,
	});
	return { messaging, token };
}

function sendToken(method: "POST" | "DELETE", token: string) {
	return fetch("/me/fcm-token", {
		method,
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ token }),
	});
}

/**
 * Requests notification permission and registers this browser's FCM token
 * with the server. No-op if Firebase config is missing (not yet supplied),
 * push isn't supported (e.g. Safari without a home-screen install), or the
 * user declines the permission prompt — job-completion notifications are a
 * nice-to-have, never a blocker for using the app.
 */
export async function enableJobNotifications(): Promise<void> {
	if (!firebaseConfig.apiKey || !vapidKey) return;
	if (!(await isSupported().catch(() => false))) return;
	if (Notification.permission === "denied") return;

	try {
		const permission = await Notification.requestPermission();
		if (permission !== "granted") return;

		const { token } = await currentToken();
		if (!token) return;

		await sendToken("POST", token);
	} catch (e) {
		console.error("failed to enable job notifications", e);
	}
}

async function removeToken(): Promise<void> {
	if (!(await isSupported())) return;
	if (Notification.permission !== "granted") return;

	const { messaging, token } = await currentToken();
	if (!token) return;

	try {
		await sendToken("DELETE", token);
	} finally {
		// Also stops delivery when the server could not be told.
		await deleteToken(messaging);
	}
}

/**
 * Unregisters this browser before logout, so that a shared device stops showing
 * the previous user's document titles. Never prompts or throws, and gives up
 * after a few seconds rather than hold up the logout.
 */
export async function disableJobNotifications(): Promise<void> {
	if (!firebaseConfig.apiKey || !vapidKey) return;

	const removal = removeToken().catch((e) => {
		console.error("failed to disable job notifications", e);
	});
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<void>((resolve) => {
		timer = setTimeout(resolve, DISABLE_TIMEOUT_MS);
	});
	await Promise.race([removal, timeout]);
	clearTimeout(timer);
}
