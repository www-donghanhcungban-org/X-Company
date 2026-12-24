// Ảnh đại diện của một trang website (server component). `src` = địa chỉ công khai, hoặc địa chỉ có xác thực khi xem trước.
import { PUBLIC_MEDIA_PATH } from "@/lib/cms/markdown";

export function CoverImage({ src, alt }: { src: string; alt: string }) {
  // eslint-disable-next-line @next/next/no-img-element -- next/image giữ bản sao đã nén riêng: gỡ trang rồi ảnh vẫn xem được
  return <img className="cover" src={src} alt={alt} />;
}

export function PageCover({ page }: { page: { coverMediaId: string | null; coverAlt: string | null } }) {
  return page.coverMediaId === null ? null : (
    <CoverImage src={`${PUBLIC_MEDIA_PATH}${page.coverMediaId}`} alt={page.coverAlt ?? ""} />
  );
}
