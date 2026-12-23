-- Trang CMS đã lưu trữ bằng mã cũ có thể còn bản hẹn giờ (published, publish_at sau archived_at). Từ nghiep-vu-7, archived_at là MỐC
-- GỠ và bản xuất bản sau mốc được hiện → nội dung đã gỡ sẽ tự hiện lại. Huỷ lịch các bản đó một lần, đúng như archivePage mới làm.
-- Đường lùi: không lùi dữ liệu (bản huỷ lịch về approved, muốn đăng thì xuất bản lại). Bản mã trước hiểu archived_at là CỜ ẨN, nên khi
-- lùi mã và khi lên lại phải chạy hai câu SQL ở docs/ops/RUNBOOK.md, mục Rollback.

UPDATE cms_revision r
   SET status = 'approved', publish_at = NULL
  FROM cms_page p
 WHERE p.id = r.page_id
   AND p.archived_at IS NOT NULL
   AND r.status = 'published'
   AND r.publish_at > p.archived_at;
