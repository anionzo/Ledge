---
id: TA-VW6MY7
title: 'PA2 motion & visual wave — Design & Motion Playbook'
status: in-review
priority: high
labels:
  - ui,motion,pa2
createdAt: '2026-12-11T01:49:36.156Z'
updatedAt: '2026-12-11T02:17:09.461Z'
timeSpent: 0
---
# PA2 motion & visual wave — Design & Motion Playbook

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Ap dung Design & Motion Playbook (PA2, giu repo Public Apache-2.0, khong keo ma Knowns UI Pro) vao renderer Ledge. Nguon: SLP inbox scout-knowns-ui-findings.md muc 6; drop-zone tu scout-upstream-findings.md A2. Nhanh feat/pa2-motion, worktree ../Ledge-wt/feat/pa2-motion.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [x] #1 Token thoi luong/easing/glide spring nam trong src/design/tokens.css; khong con ms/cubic-bezier roi ngoai tokens trong CSS da cham
- [x] #2 QuotaStrip va StackMembers gap/mo bang grid-template-rows (mo glide, dong 120ms ease-out), khong animate height
- [x] #3 Bo hover lift tren dong danh sach (.bz-item/.bz-provider); press scale theo Playbook; sliding indicator cho FilterTabs/segmented
- [x] #4 Odometer/width-stable swap cho con so quota % va bo dem; khong animate o lan mount dau hoac khi so khong doi
- [x] #5 Drop zone hub: fade-out khi tha, bo dem dragenter/dragleave chong nhay; drop stick scale(1.01) one-shot (lvq9pf AC6)
- [x] #6 Reduce-motion (OS + data-reduce-motion) cat het chuyen dong CSS va JS; achromatic chrome; chuoi moi co en + ledge/vi
- [ ] #7 Go dependency motion khong dung; typecheck/test/build xanh; anh Playwright dark+light, left+right trong SLP inbox
<!-- AC:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
[2026-12-11 lead-claude-1 ACCEPT] Peer pa2-motion (antigravity/claude-opus-5-5) candidate 8523815 tren feat/pa2-motion (worktree ../Ledge-wt/feat/pa2-motion). Lead rerun: typecheck 0, build 0, vitest 393/394 (1 fail = quotaPace clock test co san o base, da sua tren feat/quota-reliability 7736b24 -> xanh sau tich hop). Lead tu xem anh inbox/screenshots/pa2 (quota open dark, provider sheet light-left, stack+filter): dung huong, achromatic, khong tran. Bo tuy chon TooltipGroup/HoldButton/SecretField. Drop stick hieu la the nhan merge. Merge thu voi feat/quota-reliability: 1 conflict src/hub/components/QuotaStrip.tsx. AC7 cho khi tich hop.
<!-- SECTION:NOTES:END -->

