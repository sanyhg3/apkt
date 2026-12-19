# AI Paper Trader: Android app

The whole trader runs inside the app, with no PC and no server.
It watches live Binance prices, an AI (NVIDIA, Gemini or Groq) decides, and a demo broker trades with **fake money**.

## Get the APK (free, no Android Studio)

GitHub builds it for you in about 5 minutes:

1. Create a free account at github.com and make a **new repository** (private is fine).
2. Upload everything in this folder to it, including the hidden `.github` folder (on a computer you can drag the whole folder into "Upload files").
3. Open the **Actions** tab, choose **Build APK**, then **Run workflow**. (It also runs by itself after each upload.)
4. When it turns green, open the run and download **ai-paper-trader-apk** at the bottom. Unzip it to get `app-debug.apk`.
5. Send the APK to your phone and install it. Android will ask you to allow "install unknown apps" for your browser or file manager.

Prefer Android Studio? Run `npm install`, `npx cap add android`, `npx cap sync android`, `npx cap open android`, then Build > Build APK.

## First run

1. Open the app, tap **Settings**.
2. Paste your NVIDIA key from https://build.nvidia.com (it starts with `nvapi-`).
3. Tap **Load NVIDIA model list**, pick a chat model, then **Save**.

Until a key is added, the built-in rule bot does the trading.

## The limit setting

Use the **Limited / Unlimited** switch on the main screen at any time.

- **Limited**: the AI is asked once per candle close, up to your daily cap. After the cap the rule bot takes over.
- **Unlimited**: the AI is asked every N seconds with no cap from the app. If NVIDIA answers "too many requests", the app slows down and uses the rule bot for a moment.

## Good to know

- Keep the app open on screen. Android pauses apps in the background, so trading pauses too.
- Your keys and demo account are saved on the phone only.
- No internet or Binance blocked? Set **Prices** to `mock` in Settings for fake prices.
- This is a debug build for your own use, not for the Play Store.
- Prices are real, money is not. Paper results look better than real trading. Not financial advice.
