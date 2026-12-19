#!/bin/sh
# Wraps the artifact source (a fragment: claude.ai supplies the document shell)
# into a standalone page for static hosting. Single source of truth: signal-ledger.html
# The fragment splits at <header class="topbar">: everything above it is head
# material (title, font link, styles), everything from it down is the body.
set -e
src=signal-ledger.html
out=public/index.html
split=$(grep -n '^<header class="topbar">' "$src" | head -1 | cut -d: -f1)
[ -n "$split" ] || { echo "build: split marker not found in $src" >&2; exit 1; }
mkdir -p public
{
  cat <<'HEAD'
<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="description" content="Plan the next day, score every 5 minutes of your day as signal or noise, and track the ratio over time.">
<meta name="color-scheme" content="light dark">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-title" content="kyme">
<link rel="manifest" href="/manifest.webmanifest">
<link rel="icon" href="/favicon.ico" sizes="any">
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png">
<link rel="mask-icon" href="/pinned-tab.svg" color="#105143">
<meta property="og:title" content="kyme">
<meta property="og:description" content="Score every 5 minutes of your day as signal or noise, keep one task list, and keep up with friends.">
<meta property="og:image" content="https://usekyme.pages.dev/og.png">
<meta property="og:url" content="https://usekyme.pages.dev/">
<meta name="twitter:card" content="summary_large_image">
<meta name="theme-color" content="#fcfcfb" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#1a1a19" media="(prefers-color-scheme: dark)">
<style>
:root{color-scheme:light dark;padding-top:env(safe-area-inset-top,0px);padding-bottom:env(safe-area-inset-bottom,0px)}
body{margin:0;font:14px system-ui,sans-serif;background:#fcfcfb}
img{max-width:100%}
[hidden]{display:none!important}
</style>
HEAD
  head -n $((split - 1)) "$src"
  printf '</head>\n<body>\n'
  tail -n +"$split" "$src"
  printf '</body>\n</html>\n'
} > "$out"
echo "built $out ($(wc -c < "$out" | tr -d ' ') bytes)"
