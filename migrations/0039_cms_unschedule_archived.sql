-- Trang CMS đã lưu trữ bằng mã cũ có thể còn bản hẹn giờ (published, publish_at sau archived_at). Từ nghiep-vu-7, archived_at là MỐC
-- GỠ và bản xuất bản sau mốc được hiện → nội dung đã gỡ sẽ tự hiện lại. Huỷ lịch các bản đó một lần, đúng như archivePage mới làm.
-- Đường lùi: không cần (bản trước ẩn hẳn trang đã lưu trữ; bản huỷ lịch về approved, muốn đăng thì xuất bản lại).

UPDATE cms_revision r
   SET status = 'approved', publish_at = NULL
  FROM cms_page p
 WHERE p.id = r.page_id
   AND p.archived_at IS NOT NULL
   AND r.status = 'published'
   AND r.publish_at > p.archived_at;
