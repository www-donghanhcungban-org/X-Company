-- Checklist trong công việc (F-007, SPEC-work §Checklist trong công việc). Chỉ thêm bảng mới, không đụng dữ liệu cũ.
-- Thứ tự mục do ứng dụng giữ dưới khoá dòng `task` (lib/work/checklist.ts) nên không cần UNIQUE (task_id, seq): đổi chỗ hai mục
-- đi qua trạng thái trùng tạm thời. `text` là văn bản tự do của người làm, giữ như tài liệu nghiệp vụ của dự án (cùng nhóm với
-- comment, task_evidence — docs/privacy/data-map.yaml); có trong bản xuất DSAR theo người tạo.
-- Đường lùi: ứng dụng bản trước không biết bảng này và chạy nguyên. Gỡ bằng migration "contract" sau khi không còn bản nào ghi:
--   DROP TABLE task_checklist_item;
SET LOCAL lock_timeout = '5s'; -- khoá ngoại khoá bảng task trong chốc lát

CREATE TABLE task_checklist_item (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL,
  task_id uuid NOT NULL,
  seq integer NOT NULL CHECK (seq > 0),
  text text NOT NULL CHECK (length(trim(text)) BETWEEN 1 AND 300),
  done boolean NOT NULL DEFAULT false,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_by_user_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT task_checklist_item_task_fkey FOREIGN KEY (company_id, task_id) REFERENCES task (company_id, id) ON DELETE RESTRICT
);
-- Danh sách mục của một việc theo thứ tự; hai cột đầu phủ khoá ngoại.
CREATE INDEX task_checklist_item_task_idx ON task_checklist_item (task_id, company_id, seq);
