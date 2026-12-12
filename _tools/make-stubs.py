#!/usr/bin/env python3
"""Writes a small real page for every public channel's address.

GitHub Pages answers an address with no file behind it with 404.html and the
status 404, and link previews (Discord, X, WhatsApp, iMessage...) skip a page
with that status. So each fm a public channel can get (76.0 to 107.9, see
randFm on the room server) gets its own page with a 200 status and a preview
card. The page itself only draws 404.html (assets/stub.js), so these never go
stale. /channel/ is the same for private invite links, which carry their code
after the #. Run from the repo root; it rewrites every stub.
"""
import os

HEAD = '''<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https://api.radiochan.com; font-src 'self'; connect-src 'self' https://api.radiochan.com wss://api.radiochan.com https://api.openverse.org; media-src 'self' blob: data:; worker-src 'self' blob:; frame-src https://www.youtube-nocookie.com https://platform.twitter.com; manifest-src 'self'; base-uri 'none'; form-action 'none'; object-src 'none'">
  <meta name="referrer" content="no-referrer">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <meta name="robots" content="noindex, nofollow, noarchive">
  <meta name="theme-color" content="#0b0a0b">
  <title>{title}</title>
  <meta property="og:site_name" content="radiochan">
  <meta property="og:type" content="website">
  <meta property="og:title" content="{title}">
  <meta property="og:description" content="{desc}">
  <meta property="og:url" content="{url}">
  <meta property="og:image" content="https://www.radiochan.com/assets/og3.png">
  <meta property="og:image:type" content="image/png">
  <meta property="og:image:width" content="1200">
  <meta property="og:image:height" content="630">
  <meta property="og:image:alt" content="radiochan: live radio channels in your browser">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:title" content="{title}">
  <meta name="twitter:description" content="{desc}">
  <meta name="twitter:image" content="https://www.radiochan.com/assets/og3.png">
  <meta name="description" content="{desc}">
  <link rel="icon" type="image/svg+xml" href="/assets/icon3.svg">
  <link rel="icon" href="/favicon.ico" sizes="48x48">
  <link rel="apple-touch-icon" href="/assets/icon3-apple-180.png">
  <link rel="preload" href="/404.html" as="fetch" crossorigin>
  <script src="/assets/stub.js?v=1"></script>
</head>
<body style="background:#0b0a0b"></body>
</html>
'''
DESC = "a live voice channel you can tune into from your browser. free, no account, no sign-up. just tap and listen."

def write(path, title, url, desc=DESC):
    os.makedirs(path, exist_ok=True)
    with open(os.path.join(path, "index.html"), "w") as f:
        f.write(HEAD.format(title=title, desc=desc, url=url))

for t in range(760, 1080):
    fm = f"{t / 10:.1f}"
    write(f"channel/{fm}", f"{fm} fm, live on radiochan", f"https://www.radiochan.com/channel/{fm}/")
write("channel", "you're invited to a private channel on radiochan", "https://www.radiochan.com/channel/",
      "a private live voice channel, end-to-end encrypted. tune in from your browser: free, no account, no sign-up.")
