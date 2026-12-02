import { initializeApp } from 'firebase/app';
import { getAuth, connectAuthEmulator } from 'firebase/auth';
import { getFirestore, connectFirestoreEmulator } from 'firebase/firestore';

// ⚠️ ВАЖНО: Замени эти значения на свои из Firebase Console
// https://console.firebase.google.com/ → Project Settings → General → Your apps
const firebaseConfig = {
  apiKey: "AIzaSyDTDN2WIQIz2yIjuYQKuJuWBYt1_sgsdsQ",
  authDomain: "enot-space.firebaseapp.com",
  projectId: "enot-space",
  storageBucket: "enot-space.firebasestorage.app",
  messagingSenderId: "587891910947",
  appId: "1:587891910947:web:8a85980e4103313bf10496",
  measurementId: "G-HYJMR48FF0"
};

// Инициализация Firebase
const useEmulator = process.env.REACT_APP_USE_EMULATOR === 'true';
const runtimeConfig = process.env.REACT_APP_FIREBASE_PROJECT_ID ? {
  projectId: process.env.REACT_APP_FIREBASE_PROJECT_ID,
  authDomain: process.env.REACT_APP_FIREBASE_AUTH_DOMAIN,
  apiKey: process.env.REACT_APP_FIREBASE_API_KEY,
  appId: process.env.REACT_APP_FIREBASE_APP_ID,
} : firebaseConfig;
const app = initializeApp(useEmulator ? {
  apiKey: 'demo-key', authDomain: 'demo-enot-space.firebaseapp.com', projectId: 'demo-enot-space',
} : runtimeConfig);

// Сервисы
export const auth = getAuth(app);
export const db = getFirestore(app);

if (useEmulator) {
  connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true });
  connectFirestoreEmulator(db, '127.0.0.1', 8080);
}

export default app;


