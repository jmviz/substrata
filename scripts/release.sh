#!/usr/bin/env bash
set -euo pipefail

# substrata release script — single source of truth for local and CI releases
#
# Usage:
#   ./scripts/release.sh sign              # sign Firefox (unlisted) + build Chrome zip
#   ./scripts/release.sh submit            # submit to AMO (listed) + Chrome Web Store
#   ./scripts/release.sh sign --dry-run    # validate build only, skip signing
#   ./scripts/release.sh submit --dry-run  # test store credentials without submitting
#
# Prerequisites:
#   - Run 'npx wxt submit init' once to create .env.submit with store credentials
#   - Firefox JWT credentials are shared between sign and submit modes

MODE=""
DRY_RUN=false

for arg in "$@"; do
  case "$arg" in
    sign)      MODE="sign" ;;
    submit)    MODE="submit" ;;
    --dry-run) DRY_RUN=true ;;
    -h|--help)
      echo "Usage: $0 {sign|submit} [--dry-run]"
      echo ""
      echo "Modes:"
      echo "  sign     Sign Firefox extension (unlisted) for self-distribution via GitHub Releases."
      echo "           Chrome zip is built but unsigned (Chrome has no self-dist signing)."
      echo "  submit   Submit to Firefox AMO (listed) and Chrome Web Store for review."
      echo ""
      echo "Options:"
      echo "  --dry-run  sign: validate build only. submit: test store credentials."
      echo ""
      echo "⚠️  Don't use both modes for the same version — AMO may reject a version"
      echo "   that already exists on another channel (listed vs unlisted)."
      exit 0
      ;;
    *) echo "Unknown argument: $arg"; echo "Usage: $0 {sign|submit} [--dry-run]"; exit 1 ;;
  esac
done

if [ -z "$MODE" ]; then
  echo "Usage: $0 {sign|submit} [--dry-run]"
  exit 1
fi

cd "$(dirname "$0")/.."

# Load store credentials from .env.submit (local only — CI injects via env)
if [ -f .env.submit ]; then
  set -a
  # shellcheck disable=SC1091
  source .env.submit
  set +a
fi

VERSION=$(node -p "require('./package.json').version")
echo "📦 substrata v${VERSION} — mode: ${MODE}$([ "$DRY_RUN" = true ] && echo ' (dry run)')"

# --- Validate ---
echo ""
echo "🧪 Running tests..."
npm test

echo ""
echo "🔍 Running type check..."
npm run typecheck

# --- Build ---
echo ""
echo "📦 Building Firefox zip..."
npm run zip:firefox

echo ""
echo "📦 Building Chrome zip..."
npm run zip:chrome

echo ""
echo "📁 Build outputs:"
ls -lh .output/*.zip 2>/dev/null || true

# --- Mode-specific steps ---
case "$MODE" in
  sign)
    echo ""
    if [ "$DRY_RUN" = true ]; then
      echo "🧪 Dry run — skipping Firefox signing."
      echo "   Would run: npx web-ext sign --source-dir .output/firefox-mv3 --channel unlisted"
      echo "✅ Build validated. Dry run complete."
    else
      echo "🔏 Signing Firefox extension (unlisted channel)..."
      npx web-ext sign \
        --source-dir .output/firefox-mv3 \
        --channel unlisted \
        --api-key "${FIREFOX_JWT_ISSUER:?Set FIREFOX_JWT_ISSUER in .env.submit}" \
        --api-secret "${FIREFOX_JWT_SECRET:?Set FIREFOX_JWT_SECRET in .env.submit}" \
        --artifacts-dir .output

      echo ""
      echo "📁 Signed artifacts:"
      ls -lh .output/*.xpi 2>/dev/null || echo "   (no .xpi found — check web-ext output above)"

      # --- Generate updates.json for Firefox auto-updates ---
      XPI_FILE=$(ls .output/*.xpi 2>/dev/null | head -1)
      if [ -n "$XPI_FILE" ]; then
        XPI_BASENAME=$(basename "$XPI_FILE")
        XPI_HASH=$(shasum -a 256 "$XPI_FILE" | cut -d' ' -f1)
        ADDON_ID="substrata@custom.extension"
        # GITHUB_REPO_URL is set by CI; locally, fall back to placeholder
        REPO_URL="${GITHUB_REPO_URL:-https://github.com/jmviz/substrata}"

        cat > .output/updates.json <<EOF
{
  "addons": {
    "${ADDON_ID}": {
      "updates": [
        {
          "version": "${VERSION}",
          "update_link": "${REPO_URL}/releases/download/v${VERSION}/${XPI_BASENAME}",
          "update_hash": "sha256:${XPI_HASH}"
        }
      ]
    }
  }
}
EOF
        echo ""
        echo "📋 Generated updates.json (SHA-256: ${XPI_HASH})"
      else
        echo "⚠️  No .xpi found — skipping updates.json generation."
      fi

      echo ""
      echo "✅ Firefox .xpi signed and saved to .output/"
      echo "ℹ️  Chrome zip is unsigned — installable in developer mode only."
    fi
    ;;

  submit)
    echo ""
    if [ "$DRY_RUN" = true ]; then
      echo "🧪 Dry run — testing store credentials..."
      npx wxt submit --dry-run \
        --chrome-zip ".output/substrata-${VERSION}-chrome.zip" \
        --firefox-zip ".output/substrata-${VERSION}-firefox.zip" \
        --firefox-sources-zip ".output/substrata-${VERSION}-sources.zip"
      echo "✅ Credentials valid. Dry run complete."
    else
      echo "🚀 Submitting to stores..."
      npx wxt submit \
        --chrome-zip ".output/substrata-${VERSION}-chrome.zip" \
        --firefox-zip ".output/substrata-${VERSION}-firefox.zip" \
        --firefox-sources-zip ".output/substrata-${VERSION}-sources.zip"
      echo "✅ Submitted substrata v${VERSION} to AMO and Chrome Web Store."
    fi
    ;;
esac
