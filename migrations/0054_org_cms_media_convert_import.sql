-- Ngừng dùng đơn vị tổ chức (F-001), ảnh của website (F-003), chuyển yêu cầu liên hệ thành dự án, nhập dữ liệu ban đầu (Q03).
-- Chỉ thêm cột có giá trị mặc định, bảng mới, ràng buộc và index; không đổi dữ liệu cũ.
-- `active`: đơn vị ngừng dùng ẩn khỏi ô chọn nhưng giữ dòng, vì lịch sử công tác và chấm công trỏ tới nó.
-- `version`: chống ghi đè ở biểu mẫu sửa; trigger tăng nên mọi đường sửa đều được tính. Chuyển phòng ban trong cây không tính: nó
-- có cách chống ghi đè riêng (`expected_parent_id`) và không đụng ô nào của biểu mẫu này.
-- Đường lùi: bản trước không biết các cột, bảng này và chạy nguyên; nhưng nó vẫn hiện đơn vị đã ngừng dùng trong ô chọn và ảnh của
-- trang công khai trả 404. Gỡ bằng migration "contract" sau khi không còn bản nào dùng.
SET LOCAL lock_timeout = '5s';

ALTER TABLE branch ADD COLUMN active boolean NOT NULL DEFAULT true, ADD COLUMN version integer NOT NULL DEFAULT 1;
ALTER TABLE department ADD COLUMN active boolean NOT NULL DEFAULT true, ADD COLUMN version integer NOT NULL DEFAULT 1;
ALTER TABLE worksite ADD COLUMN version integer NOT NULL DEFAULT 1;

CREATE TRIGGER branch_version_bump BEFORE UPDATE OF name, active ON branch
  FOR EACH ROW EXECUTE FUNCTION bump_row_version();
CREATE TRIGGER department_version_bump BEFORE UPDATE OF name, active ON department
  FOR EACH ROW EXECUTE FUNCTION bump_row_version();
CREATE TRIGGER worksite_version_bump BEFORE UPDATE OF name, branch_id, address, lat, lng, radius_m, active ON worksite
  FOR EACH ROW EXECUTE FUNCTION bump_row_version();

-- Ảnh của website. Tệp nằm ở kho private; trang công khai chỉ lấy được ảnh mà bản ĐANG xuất bản dùng (lib/cms/media.ts).
-- Metadata (EXIF, GPS, XMP) đã bỏ trước khi lưu. `alt` bắt buộc (WCAG 1.1.1).
CREATE TABLE cms_media (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES company (id) ON DELETE RESTRICT,
  storage_key text NOT NULL UNIQUE,
  sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  mime text NOT NULL CHECK (mime IN ('image/png', 'image/jpeg', 'image/webp')),
  size_bytes integer NOT NULL CHECK (size_bytes BETWEEN 1 AND 5242880),
  alt text NOT NULL CHECK (length(trim(alt)) BETWEEN 1 AND 300),
  uploaded_by_user_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, id),
  CONSTRAINT cms_media_uploader_fkey FOREIGN KEY (company_id, uploaded_by_user_id) REFERENCES app_user (company_id, id) ON DELETE RESTRICT
);
CREATE INDEX cms_media_recent_idx ON cms_media (company_id, created_at DESC, id);
CREATE INDEX cms_media_uploader_idx ON cms_media (uploaded_by_user_id, company_id);
-- Không sửa, không xoá: bản đã xuất bản và lịch sử phiên bản trỏ tới đúng ảnh đã duyệt.
REVOKE UPDATE, DELETE, TRUNCATE ON cms_media FROM xc_app_rw;

ALTER TABLE cms_revision ADD COLUMN cover_media_id uuid;
ALTER TABLE cms_revision ADD CONSTRAINT cms_revision_cover_fkey
  FOREIGN KEY (company_id, cover_media_id) REFERENCES cms_media (company_id, id) ON DELETE RESTRICT NOT VALID;
ALTER TABLE cms_revision VALIDATE CONSTRAINT cms_revision_cover_fkey;
CREATE INDEX cms_revision_cover_idx ON cms_revision (cover_media_id, company_id) WHERE cover_media_id IS NOT NULL;

-- Dự án tạo từ một yêu cầu liên hệ: mỗi yêu cầu tối đa một dự án (UNIQUE quyết định khi hai người cùng bấm).
ALTER TABLE project ADD COLUMN source_inquiry_id uuid;
ALTER TABLE project ADD CONSTRAINT project_source_inquiry_fkey
  FOREIGN KEY (company_id, source_inquiry_id) REFERENCES inquiry (company_id, id) ON DELETE RESTRICT NOT VALID;
ALTER TABLE project VALIDATE CONSTRAINT project_source_inquiry_fkey;
CREATE UNIQUE INDEX project_source_inquiry_key ON project (source_inquiry_id, company_id) WHERE source_inquiry_id IS NOT NULL;

-- Nhập dữ liệu ban đầu: mã lô chống chạy lại, khoá tự nhiên của từng dòng chống nhân đôi giữa các lô. Khoá lưu dạng băm vì có thể
-- chứa mã nhân viên. Hai bảng chỉ thêm.
CREATE TABLE import_batch (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES company (id) ON DELETE RESTRICT,
  code text NOT NULL CHECK (code ~ '^[A-Za-z0-9._-]{1,50}$'),
  kind text NOT NULL CHECK (kind IN ('employee', 'assignment', 'leave_balance', 'project', 'task')),
  content_sha256 text NOT NULL CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
  created_count integer NOT NULL CHECK (created_count >= 0),
  skipped_count integer NOT NULL CHECK (skipped_count >= 0),
  created_by_user_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, id),
  UNIQUE (company_id, code),
  CONSTRAINT import_batch_creator_fkey FOREIGN KEY (company_id, created_by_user_id) REFERENCES app_user (company_id, id) ON DELETE RESTRICT
);
CREATE INDEX import_batch_creator_idx ON import_batch (created_by_user_id, company_id);
CREATE TABLE import_row (
  company_id uuid NOT NULL,
  kind text NOT NULL,
  key_sha256 text NOT NULL CHECK (key_sha256 ~ '^[0-9a-f]{64}$'),
  batch_id uuid NOT NULL,
  PRIMARY KEY (company_id, kind, key_sha256),
  CONSTRAINT import_row_batch_fkey FOREIGN KEY (company_id, batch_id) REFERENCES import_batch (company_id, id) ON DELETE RESTRICT
);
CREATE INDEX import_row_batch_idx ON import_row (batch_id, company_id);
REVOKE UPDATE, DELETE, TRUNCATE ON import_batch, import_row FROM xc_app_rw;
