import { expect, test } from "@playwright/test";
import { violationsOf } from "./helpers";

// Tiêu đề trang biến mất chốc lát thì quét lại, nhưng lỗi khác thấy ở lần đầu không được mất theo.
const scans = (...results: string[][]) => {
  let n = 0;
  return () => Promise.resolve(results[n++]!.map((id) => ({ id })));
};
const ids = async (...results: string[][]) => (await violationsOf(scans(...results))).map((v) => v.id);

test("quét lại vì thiếu tiêu đề: giữ mọi vi phạm khác của lần đầu, không lặp @desktop", async () => {
  expect(await ids(["document-title"], [])).toEqual([]);
  expect(await ids(["document-title", "button-name"], [])).toEqual(["button-name"]);
  expect(await ids(["document-title", "button-name"], ["button-name", "label"])).toEqual([
    "button-name",
    "label",
  ]);
  expect(await ids(["document-title"], ["document-title"])).toEqual(["document-title"]);
  expect(await ids(["label"])).toEqual(["label"]);
});
