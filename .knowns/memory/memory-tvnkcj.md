---
id: tvnkcj
title: 'W3 shelf-reliability decisions & test patterns'
layer: project
status: proposed
tags:
  - ledge
  - shelf
  - testing
createdAt: '2026-12-11T02:58:59.382Z'
updatedAt: '2026-12-11T02:58:59.382Z'
---

Lead da chap nhan 2 lech assignment cua peer (7cb72ef): (a) merge nhieu .unreadable.*.bak khac noi dung = union+dedup (theo id roi theo signature), khong newest-wins — an toan hon cho invariant khong mat lich su; (b) payloads/*.txt co the ton du moi coi khi persist bi chan roi thoat — chap nhan nhu upstream. clearUnpinnedOnRestart quet luon history vua merge o cung lan khoi dong (dung nghia setting). CF_HDROP chua smoke tren Windows that. Test patterns tai dung: vi.mock node:fs + hang doi ma loi cho fs loi; fake bindings dung hop dong DragQueryFileW cho CF_HDROP khong can Windows.
