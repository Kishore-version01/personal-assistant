# Personal AI Assistant — Mobile Frontend (Expo / React Native)

React Native + Expo mobile client for the Personal AI Assistant.

---

## 1. Setup & Installation

Ensure Node.js ($\ge$ v20) and npm are installed.

```bash
cd frontend
npm install
```

---

## 2. Running the Application

### Start Expo Development Server
```bash
npm start
```
Or with specific platforms:
* **Web:** `npm run web`
* **Android:** `npm run android`
* **iOS:** `npm run ios`

### Running in Expo Go
1. Install the **Expo Go** app from Google Play Store or Apple App Store.
2. Start the dev server: `npm start`.
3. Scan the QR code displayed in the terminal using your phone camera (iOS) or the Expo Go app (Android).

> **Important Limitation for Android Expo Go (SDK 53+)**:
> Remote push notifications cannot be received in Expo Go on Android starting with Expo SDK 53.
> `expo-notifications` executes `DevicePushTokenAutoRegistration.fx` at bundle load time which throws `warnOfExpoGoPushUsage` if imported under Android Expo Go.
> The app employs `src/config/capabilities.ts` to detect Android Expo Go prior to loading native notification modules, lazily isolating `expo-notifications` to prevent runtime crashes while preserving full remote push functionality for custom development builds (`npx expo run:android` or EAS Build).

---

## 3. Running Frontend Tests & Type Checking

### Unit Tests
The frontend test suite runs automated unit tests with mocked native APIs (`expo-secure-store`, `expo-notifications`, `expo-constants`, `expo-device`):

```bash
npm test
```

### TypeScript Strict Type Checking
```bash
npm run typecheck
```

---

## 4. Configuration & Native Push Notifications

### Environment Settings (`src/config/env.ts`)
* `EXPO_PUBLIC_CLOUD_API_URL`: Base URL of the backend service (e.g. `http://10.0.2.2:8000` for Android emulator, `http://localhost:8000` for iOS simulator/web).
* `EXPO_PUBLIC_EAS_PROJECT_ID`: EAS Project ID required by Expo Push Notification services.

> **Security Architecture Notice**:
> Public environment variables (`EXPO_PUBLIC_*`) and `app.json` properties are bundled directly into the client JavaScript package.
> **Never store secrets** (`GEMINI_API_KEY`, `CLOUD_API_KEY`) in environment files or `app.json`.
> Secrets are strictly stored on-device using `SecureCredentialStore` (`src/config/storage.ts`) via `expo-secure-store`.

### EAS Project ID Configuration
To obtain a valid EAS Project ID for push notifications:
1. Log in to Expo CLI: `npx eas login`
2. Initialize EAS: `npx eas init`
3. The generated `projectId` UUID is placed in `app.json`:
   ```json
   "extra": {
     "eas": {
       "projectId": "<your-eas-project-id-uuid>"
     }
   }
   ```
4. If `projectId` is missing, the application enters `configuration_missing` status and safely disables token registration.

---

## 5. Development Builds for Remote Push Testing

For testing actual remote push notifications on physical devices:
1. Create a development build:
   ```bash
   npx eas build --profile development --platform android
   # or for iOS
   npx eas build --profile development --platform ios
   ```
2. Install the resulting development build APK/IPA onto your physical device.
3. Start the local server with `npx expo start --dev-client`.
4. The application will obtain a real `ExponentPushToken[...]` and cache it in memory.

---

## 6. Testing Verification Status (Phase 4.1)

* **Automated Unit Tests**: 35 unit tests passing using mocked native storage and notification APIs (`storage.test.ts`, `notifications.test.ts`, `env.test.ts`, `capabilities.test.ts`).
* **TypeScript Strict Check**: Passes with 0 errors (`tsc --noEmit`).
* **Expo Go / Physical Device**: Successfully launched and visually verified on physical Android hardware via Expo Go, confirming safe `unsupported_environment` degradation without runtime crashes. (Actual remote push token acquisition on a physical device remains an outstanding step requiring an active EAS Project ID and custom development build).
