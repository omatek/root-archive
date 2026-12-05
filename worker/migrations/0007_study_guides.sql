PRAGMA foreign_keys = ON;

CREATE TABLE study_guides (
  id TEXT PRIMARY KEY CHECK(length(id) = 36),
  slug TEXT NOT NULL UNIQUE CHECK(length(slug) BETWEEN 3 AND 80 AND slug NOT GLOB '*[^a-z0-9-]*'),
  course_id TEXT NOT NULL,
  title TEXT NOT NULL CHECK(length(title) BETWEEN 3 AND 120),
  scope TEXT NOT NULL DEFAULT '' CHECK(length(scope) <= 60),
  semester TEXT NOT NULL DEFAULT '' CHECK(length(semester) <= 20),
  version TEXT NOT NULL DEFAULT 'v1' CHECK(length(version) BETWEEN 2 AND 16),
  status TEXT NOT NULL CHECK(status IN ('draft','published','unpublished','removed')),
  record_version INTEGER NOT NULL DEFAULT 1 CHECK(record_version > 0),
  current_revision_id TEXT,
  published_revision_id TEXT,
  view_count INTEGER NOT NULL DEFAULT 0 CHECK(view_count >= 0),
  download_count INTEGER NOT NULL DEFAULT 0 CHECK(download_count >= 0),
  created_at TEXT NOT NULL,
  published_at TEXT,
  updated_at TEXT NOT NULL,
  published_by TEXT NOT NULL,
  reason TEXT,
  last_operation TEXT NOT NULL
);
CREATE INDEX study_guides_catalog ON study_guides(status, course_id, published_at DESC, id);

CREATE TABLE study_guide_revisions (
  id TEXT PRIMARY KEY CHECK(length(id) = 36),
  guide_id TEXT NOT NULL REFERENCES study_guides(id),
  version_label TEXT NOT NULL CHECK(length(version_label) BETWEEN 2 AND 16),
  html_object_key TEXT NOT NULL UNIQUE,
  html_size INTEGER NOT NULL CHECK(html_size > 0 AND html_size <= 2097152),
  html_etag TEXT,
  html_sha256 TEXT NOT NULL CHECK(length(html_sha256) = 64 AND html_sha256 NOT GLOB '*[^0-9a-f]*'),
  script_sha256 TEXT CHECK(script_sha256 IS NULL OR length(script_sha256) = 44),
  pdf_object_key TEXT NOT NULL UNIQUE,
  pdf_size INTEGER NOT NULL CHECK(pdf_size > 0 AND pdf_size <= 25165824),
  pdf_etag TEXT,
  pdf_sha256 TEXT NOT NULL CHECK(length(pdf_sha256) = 64 AND pdf_sha256 NOT GLOB '*[^0-9a-f]*'),
  status TEXT NOT NULL CHECK(status IN ('uploading','ready','delete_pending','deleted')),
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  upload_deadline TEXT NOT NULL,
  delete_after TEXT,
  delete_attempts INTEGER NOT NULL DEFAULT 0,
  last_delete_error TEXT,
  deleted_at TEXT
);
CREATE INDEX study_guide_revisions_guide ON study_guide_revisions(guide_id, created_at);
CREATE INDEX study_guide_revisions_cleanup ON study_guide_revisions(status, delete_after, upload_deadline);

CREATE TABLE study_guide_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  guide_id TEXT NOT NULL REFERENCES study_guides(id),
  action TEXT NOT NULL CHECK(action IN ('guide_uploaded','guide_published','guide_updated','guide_unpublished','guide_removed','guide_upload_abandoned')),
  actor TEXT NOT NULL,
  created_at TEXT NOT NULL,
  reason TEXT,
  operation_id TEXT NOT NULL UNIQUE
);
CREATE INDEX study_guide_audit_guide ON study_guide_audit(guide_id, id);

CREATE TRIGGER catalog_study_guide_insert AFTER INSERT ON study_guides BEGIN UPDATE catalog_state SET generation = lower(hex(randomblob(16))) WHERE singleton = 1; END;
CREATE TRIGGER catalog_study_guide_update AFTER UPDATE OF id,slug,course_id,title,scope,semester,version,status,published_revision_id,published_at,updated_at,published_by ON study_guides BEGIN UPDATE catalog_state SET generation = lower(hex(randomblob(16))) WHERE singleton = 1; END;
CREATE TRIGGER catalog_study_guide_delete AFTER DELETE ON study_guides BEGIN UPDATE catalog_state SET generation = lower(hex(randomblob(16))) WHERE singleton = 1; END;
