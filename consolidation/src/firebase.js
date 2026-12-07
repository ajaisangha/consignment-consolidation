import { getFirestore } from "firebase/firestore";
// Import the functions you need from the SDKs you need
import { initializeApp } from "firebase/app";
// TODO: Add SDKs for Firebase products that you want to use
// https://firebase.google.com/docs/web/setup#available-libraries

// Your web app's Firebase configuration
const firebaseConfig = {
  apiKey: "AIzaSyAMNQAfuBKAx3jMYqfS4EDsqylnCHsoLNA",
  authDomain: "consolidation-4387a.firebaseapp.com",
  projectId: "consolidation-4387a",
  storageBucket: "consolidation-4387a.firebasestorage.app",
  messagingSenderId: "1090394642543",
  appId: "1:1090394642543:web:931a023ea31606d005959a"
};

// Initialize Firebase
const app = initializeApp(firebaseConfig);
export const db = getFirestore(app);