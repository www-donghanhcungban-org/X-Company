// Đích của form tìm kiếm khi gửi POST: chỉ chuyển sang trang kết quả, không đọc dữ liệu. Trang đó tự kiểm phiên và quyền.
import { SEARCH_MAX } from "@/lib/search";

export async function POST(req: Request): Promise<Response> {
  const q = await req.formData().then(
    (f) => f.get("q"),
    () => null,
  );
  const text = typeof q === "string" ? q.trim().slice(0, SEARCH_MAX) : "";
  return new Response(null, {
    status: 303,
    headers: {
      location: text === "" ? "/app/tim-kiem" : `/app/tim-kiem?${new URLSearchParams({ q: text })}`,
      "cache-control": "no-store",
    },
  });
}
