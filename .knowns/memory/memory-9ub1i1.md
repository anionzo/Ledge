---
id: 9ub1i1
title: 'readDurationMs: JS doc thoi luong animation tu token CSS'
layer: project
category: pattern
status: proposed
tags:
  - motion
createdAt: '2026-12-11T02:17:10.653Z'
updatedAt: '2026-12-11T02:17:10.653Z'
---

src/design/motion.ts readDurationMs(token) doc --bz-dur-* tu computed style nen JS cho exit dung bang CSS va tu ve 0 khi reduce-motion (OS hoac :root[data-reduce-motion=true]). Moi exit dung timer theo token, khong dung animationend. Harness chup renderer khong display: SLP inbox screenshots/pa2/harness (stub window.ledge, out/renderer + Playwright slp-pw).
