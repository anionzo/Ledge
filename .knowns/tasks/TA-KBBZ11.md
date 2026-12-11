---
id: TA-KBBZ11
title: 'Quota & Electron reliability — 429 throttle, cooldown ben, Electron 44.x'
status: in-review
priority: high
labels:
  - quota,reliability,upstream
createdAt: '2026-12-11T01:49:37.064Z'
updatedAt: '2026-12-11T02:05:45.276Z'
timeSpent: 0
---
# Quota & Electron reliability — 429 throttle, cooldown ben, Electron 44.x

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Port y tuong agent-notch 8d2b234 + b7a09c7 (429 la throttle, retry-after, cooldown khong bi force vuot, leo 60s->15m, luu qua restart) theo Honesty rule; bump Electron 44.x moi nhat + electron-builder >=26.18.1; README ghi ro doc Credential Manager read-only. Nguon: SLP inbox scout-upstream-findings.md B1/B4/B5/C/Goi 1. Nhanh feat/quota-reliability.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [x] #1 HttpResult co headers; 429 thanh trang thai rate-limited rieng, ton trong retry-after (bo qua retry-after 0)
- [x] #2 429 lien tiep leo 60s->120->240... toi da 15 phut, reset o phan hoi OK dau tien; loi khac giu backoff cu (tran 5 phut)
- [x] #3 gauge:refresh force khong xuyen cooldown 429; UI hien 'dang bi gioi han, thu lai sau ~Xm', so cu gan stale, khong bia so
- [x] #4 Cooldown luu nhe ra userData (khong luu so quota), doc lai khi khoi dong
- [x] #5 Electron lock len 44.x moi nhat, electron-builder >=26.18.1; npm audit ghi vao report
- [x] #6 Test moi cho 429/retry-after/chuoi leo/force/restart; typecheck/test/build xanh
<!-- AC:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
[2026-12-11 lead-claude-1 ACCEPT] Peer quota-reliability (antigravity/claude-sonnet-5-5) candidate 2332897 tren feat/quota-reliability (worktree ../Ledge-wt/feat/quota-reliability). Lead review diff throttle.ts/cache.ts/http.ts/index.ts/cooldownStore.ts/UI + rerun: typecheck 0, vitest 452/452 (baseline 364/365, 1 fail do dong ho da pin), build 0. Electron 44.12.2, electron-builder 26.18.1, npm audit --omit=dev = 0. Rate-limited = state error + rateLimit.retryAt (khong them QuotaState moi - chap nhan). Chuoi en nam o src/i18n/index.ts. Chua merge main (cho nguoi dung).
<!-- SECTION:NOTES:END -->

