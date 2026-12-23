-- Yêu cầu rút đồng ý theo TỪNG mục đích: "kho nhân tài" là đồng ý riêng (D-030), rút riêng được mà không dừng xét tuyển.
-- Chỉ thêm một cột NULL được: NULL = rút mọi đồng ý đang hiệu lực (hành vi cũ, gồm mọi yêu cầu tạo trước migration này).
-- Mục đích hợp lệ theo loại chủ thể kiểm ở ứng dụng (CONSENT_PURPOSES, lib/privacy/consent.ts) như consent_record.purpose_id.
-- Đường lùi: ứng dụng bản trước không đọc cột này và sẽ rút MỌI đồng ý khi hoàn tất yêu cầu có `purposes`; trước khi lùi, hoàn tất
-- hoặc từ chối các yêu cầu đang mở có purposes IS NOT NULL. Gỡ cột bằng migration "contract" khi không còn bản nào ghi.

ALTER TABLE data_subject_request ADD COLUMN purposes text[];
ALTER TABLE data_subject_request ADD CONSTRAINT data_subject_request_purposes_check
  CHECK (purposes IS NULL
         OR (kind = 'withdraw_consent' AND cardinality(purposes) > 0 AND array_position(purposes, NULL) IS NULL));
