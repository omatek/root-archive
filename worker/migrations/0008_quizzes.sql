PRAGMA foreign_keys = ON;

CREATE TABLE quizzes (
  id TEXT PRIMARY KEY CHECK(length(id) = 36),
  slug TEXT NOT NULL UNIQUE CHECK(length(slug) BETWEEN 3 AND 80 AND slug NOT GLOB '*[^a-z0-9-]*'),
  course_id TEXT NOT NULL,
  title TEXT NOT NULL CHECK(length(title) BETWEEN 3 AND 120),
  scope TEXT NOT NULL DEFAULT '' CHECK(length(scope) <= 60),
  semester TEXT NOT NULL DEFAULT '' CHECK(length(semester) <= 20),
  version TEXT NOT NULL DEFAULT 'v1' CHECK(length(version) BETWEEN 2 AND 16),
  item_count INTEGER NOT NULL CHECK(item_count > 0),
  total_marks INTEGER NOT NULL CHECK(total_marks > 0),
  duration_minutes INTEGER NOT NULL CHECK(duration_minutes BETWEEN 0 AND 360),
  status TEXT NOT NULL CHECK(status IN ('draft','published','unpublished','removed')),
  record_version INTEGER NOT NULL DEFAULT 1 CHECK(record_version > 0),
  current_revision_id TEXT,
  published_revision_id TEXT,
  view_count INTEGER NOT NULL DEFAULT 0 CHECK(view_count >= 0),
  created_at TEXT NOT NULL,
  published_at TEXT,
  updated_at TEXT NOT NULL,
  published_by TEXT NOT NULL,
  reason TEXT,
  last_operation TEXT NOT NULL
);
CREATE INDEX quizzes_catalog ON quizzes(status, course_id, published_at DESC, id);

CREATE TABLE quiz_revisions (
  id TEXT PRIMARY KEY CHECK(length(id) = 36),
  quiz_id TEXT NOT NULL REFERENCES quizzes(id),
  version_label TEXT NOT NULL CHECK(length(version_label) BETWEEN 2 AND 16),
  html_object_key TEXT NOT NULL UNIQUE,
  html_size INTEGER NOT NULL CHECK(html_size > 0 AND html_size <= 2097152),
  html_etag TEXT,
  html_sha256 TEXT NOT NULL CHECK(length(html_sha256) = 64 AND html_sha256 NOT GLOB '*[^0-9a-f]*'),
  item_count INTEGER NOT NULL CHECK(item_count > 0),
  total_marks INTEGER NOT NULL CHECK(total_marks > 0),
  duration_minutes INTEGER NOT NULL CHECK(duration_minutes BETWEEN 0 AND 360),
  status TEXT NOT NULL CHECK(status IN ('uploading','ready','delete_pending','deleted')),
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  upload_deadline TEXT NOT NULL,
  delete_after TEXT,
  delete_attempts INTEGER NOT NULL DEFAULT 0,
  last_delete_error TEXT,
  deleted_at TEXT
);
CREATE INDEX quiz_revisions_quiz ON quiz_revisions(quiz_id, created_at);
CREATE INDEX quiz_revisions_cleanup ON quiz_revisions(status, delete_after, upload_deadline);

CREATE TABLE quiz_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  quiz_id TEXT NOT NULL REFERENCES quizzes(id),
  action TEXT NOT NULL CHECK(action IN ('quiz_uploaded','quiz_published','quiz_updated','quiz_unpublished','quiz_removed','quiz_upload_abandoned')),
  actor TEXT NOT NULL,
  created_at TEXT NOT NULL,
  reason TEXT,
  operation_id TEXT NOT NULL UNIQUE
);
CREATE INDEX quiz_audit_quiz ON quiz_audit(quiz_id, id);

CREATE TRIGGER catalog_quiz_insert AFTER INSERT ON quizzes BEGIN UPDATE catalog_state SET generation = lower(hex(randomblob(16))) WHERE singleton = 1; END;
CREATE TRIGGER catalog_quiz_update AFTER UPDATE OF id,slug,course_id,title,scope,semester,version,item_count,total_marks,duration_minutes,status,published_revision_id,published_at,updated_at,published_by ON quizzes BEGIN UPDATE catalog_state SET generation = lower(hex(randomblob(16))) WHERE singleton = 1; END;
CREATE TRIGGER catalog_quiz_delete AFTER DELETE ON quizzes BEGIN UPDATE catalog_state SET generation = lower(hex(randomblob(16))) WHERE singleton = 1; END;
