// Shared auth, multipart, Turnstile and filename helpers used by moderation.ts, moderation-auth.ts and study-guides.ts.
// Extracted unchanged from the retired legacy GitHub-PR Worker.
import { createRemoteJWKSet, errors as joseErrors, jwtVerify } from "jose";
import rawCoursesCatalog from "../site/courses.json";

type ResourceType = "Practice Questions" | "Summary" | "Notes" | "Test Bank" | "Other";

interface CourseCatalogEntry {
  id: string;
  name: string;
  tracks: string[];
}

interface VerifiedStudentIdentity {
  sub: string;
  email: string;
}

export interface ValidatedSubmissionPayload {
  courseId: string;
  type: ResourceType;
  title: string;
  semester: string;
  contributor: string | null;
  turnstileToken: string;
  fileName: string;
  fileExtension: string;
  fileMimeType: string;
  fileBytes: Uint8Array;
}

interface TurnstileVerifyResponse {
  success?: boolean;
  "error-codes"?: string[];
}

const MAX_BODY_SIZE_BYTES = 25 * 1024 * 1024; // 26,214,400 bytes (25 MiB)
const UPSTREAM_TIMEOUT_MS = 15_000;
const TURNSTILE_VERIFY_ENDPOINT = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const WORKER_USER_AGENT = "root-archive-worker/1.0";

const GOOGLE_JWKS_URL = new URL("https://www.googleapis.com/oauth2/v3/certs");
const GOOGLE_JWKS = createRemoteJWKSet(GOOGLE_JWKS_URL, {
  timeoutDuration: UPSTREAM_TIMEOUT_MS,
  cooldownDuration: 30_000,
});
const GOOGLE_ALLOWED_ISSUERS = ["https://accounts.google.com", "accounts.google.com"];
const PERMITTED_UNIVERSITY_DOMAIN = "std.aum.edu.jo";
const MIN_JWT_LENGTH = 64;
const MAX_JWT_LENGTH = 4096;
const COMPACT_JWS_REGEX = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const MIN_REASONABLE_IAT_SECONDS = 1700000000; // 2023-11-14T22:13:20Z
const MAX_TOKEN_AGE_SECONDS = 86400; // 24 hours
const CLOCK_SKEW_TOLERANCE_SECONDS = 30;

const COURSE_ID_REGEX = /^\d{6,7}$/;
const CONTROL_CHARS_REGEX = /[\x00-\x1F\x7F-\x9F]/;

/**
 * Authoritative allowlist of official AUM course IDs imported directly from
 * ../site/courses.json at build time (127 unique courses across Cybersecurity, CS, and AI).
 */
const KNOWN_COURSE_IDS: ReadonlySet<string> = new Set<string>(
  Array.isArray(rawCoursesCatalog)
    ? (rawCoursesCatalog as CourseCatalogEntry[])
        .map((entry) => (typeof entry?.id === "string" ? entry.id.trim() : ""))
        .filter((id) => COURSE_ID_REGEX.test(id))
    : []
);

const PERMITTED_RESOURCE_TYPES: ReadonlySet<ResourceType> = new Set<ResourceType>([
  "Practice Questions",
  "Summary",
  "Notes",
  "Test Bank",
  "Other",
]);

const PERMITTED_FORM_FIELDS: ReadonlySet<string> = new Set<string>([
  "course_id",
  "type",
  "title",
  "semester",
  "file",
  "turnstile_token",
  "contributor",
]);

interface FileTypePolicy {
  canonicalMime: string;
  allowedMimes: ReadonlySet<string>;
  signature: readonly number[];
  disposition: "inline" | "attachment";
}

const FILE_TYPE_POLICIES: Readonly<Record<string, FileTypePolicy>> = {
  ".pdf": {
    canonicalMime: "application/pdf",
    allowedMimes: new Set(["application/pdf"]),
    signature: [0x25, 0x50, 0x44, 0x46, 0x2d], // %PDF-
    disposition: "inline",
  },
  ".docx": {
    canonicalMime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    allowedMimes: new Set([
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ]),
    signature: [0x50, 0x4b, 0x03, 0x04], // PK.. (ZIP container)
    disposition: "attachment",
  },
  ".zip": {
    canonicalMime: "application/zip",
    allowedMimes: new Set([
      "application/zip",
      "application/x-zip-compressed",
      "multipart/x-zip",
    ]),
    signature: [0x50, 0x4b, 0x03, 0x04], // PK..
    disposition: "attachment",
  },
  ".png": {
    canonicalMime: "image/png",
    allowedMimes: new Set(["image/png"]),
    signature: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], // PNG header
    disposition: "inline",
  },
  ".jpg": {
    canonicalMime: "image/jpeg",
    allowedMimes: new Set(["image/jpeg", "image/pjpeg"]),
    signature: [0xff, 0xd8, 0xff], // JPEG SOI + marker
    disposition: "inline",
  },
};

export class WorkerHttpError extends Error {
  public readonly status: number;
  public readonly clientMessage: string;

  constructor(status: number, clientMessage: string) {
    super(clientMessage);
    this.name = "WorkerHttpError";
    this.status = status;
    this.clientMessage = clientMessage;
  }
}

export async function verifyGoogleStudentToken(
  request: Request,
  env: { GOOGLE_CLIENT_ID: string }
): Promise<VerifiedStudentIdentity> {
  const authHeader = request.headers.get("Authorization");
  if (!authHeader || typeof authHeader !== "string" || CONTROL_CHARS_REGEX.test(authHeader)) {
    throw new WorkerHttpError(401, "Authentication required or invalid.");
  }

  const bearerMatch = /^Bearer\s+([^\s]+)$/.exec(authHeader.trim());
  if (!bearerMatch) {
    throw new WorkerHttpError(401, "Authentication required or invalid.");
  }

  const token = bearerMatch[1];
  if (
    token.length < MIN_JWT_LENGTH ||
    token.length > MAX_JWT_LENGTH ||
    !COMPACT_JWS_REGEX.test(token)
  ) {
    throw new WorkerHttpError(401, "Authentication required or invalid.");
  }

  let payload: Record<string, unknown>;
  try {
    const verificationResult = await jwtVerify(token, GOOGLE_JWKS, {
      algorithms: ["RS256"],
      issuer: GOOGLE_ALLOWED_ISSUERS,
      audience: env.GOOGLE_CLIENT_ID.trim(),
      clockTolerance: CLOCK_SKEW_TOLERANCE_SECONDS,
    });
    payload = verificationResult.payload as Record<string, unknown>;
  } catch (err: unknown) {
    if (
      err instanceof joseErrors.JWKSTimeout ||
      (err instanceof Error &&
        err.name === "TypeError" &&
        !(err instanceof joseErrors.JOSEError))
    ) {
      throw new WorkerHttpError(
        503,
        "Upstream Google authentication verification service is temporarily unavailable."
      );
    }
    throw new WorkerHttpError(401, "Authentication required or invalid.");
  }

  const nowSeconds = Math.floor(Date.now() / 1000);
  const exp = payload.exp;
  const iat = payload.iat;
  const sub = payload.sub;
  const email = payload.email;
  const emailVerified = payload.email_verified;

  if (
    typeof exp !== "number" ||
    !Number.isFinite(exp) ||
    exp + CLOCK_SKEW_TOLERANCE_SECONDS <= nowSeconds
  ) {
    throw new WorkerHttpError(401, "Authentication required or invalid.");
  }

  if (
    typeof iat !== "number" ||
    !Number.isFinite(iat) ||
    iat < MIN_REASONABLE_IAT_SECONDS ||
    iat > nowSeconds + CLOCK_SKEW_TOLERANCE_SECONDS ||
    nowSeconds - iat > MAX_TOKEN_AGE_SECONDS
  ) {
    throw new WorkerHttpError(401, "Authentication required or invalid.");
  }

  if (
    typeof sub !== "string" ||
    sub.trim().length === 0 ||
    sub.length > 255 ||
    CONTROL_CHARS_REGEX.test(sub)
  ) {
    throw new WorkerHttpError(401, "Authentication required or invalid.");
  }

  if (
    typeof email !== "string" ||
    email.trim().length === 0 ||
    email.length > 320 ||
    CONTROL_CHARS_REGEX.test(email) ||
    emailVerified !== true
  ) {
    throw new WorkerHttpError(401, "Authentication required or invalid.");
  }

  const hd = payload.hd;
  if (
    typeof hd !== "string" ||
    hd.trim().toLowerCase() !== PERMITTED_UNIVERSITY_DOMAIN ||
    !isExactUniversityEmail(email, PERMITTED_UNIVERSITY_DOMAIN)
  ) {
    throw new WorkerHttpError(
      403,
      "Forbidden: Uploads require an authenticated @std.aum.edu.jo student account."
    );
  }

  return { sub: sub.trim(), email: email.trim().toLowerCase() };
}

function isExactUniversityEmail(email: string, expectedDomain: string): boolean {
  const normalized = email.trim().toLowerCase();
  const atIndex = normalized.indexOf("@");
  if (atIndex <= 0 || atIndex !== normalized.lastIndexOf("@")) {
    return false;
  }
  const localPart = normalized.slice(0, atIndex);
  const domainPart = normalized.slice(atIndex + 1);
  if (localPart.length === 0 || CONTROL_CHARS_REGEX.test(normalized)) {
    return false;
  }
  return domainPart === expectedDomain;
}

export async function parseMultipartWithByteLimit(
  request: Request,
  maxBytes: number
): Promise<FormData> {
  const contentLengthHeader = request.headers.get("Content-Length");
  if (contentLengthHeader !== null && contentLengthHeader.trim() !== "") {
    if (!/^\d+$/.test(contentLengthHeader.trim())) {
      throw new WorkerHttpError(400, "Invalid Content-Length header.");
    }
    const declaredLength = Number(contentLengthHeader.trim());
    if (!Number.isSafeInteger(declaredLength) || declaredLength < 0) {
      throw new WorkerHttpError(400, "Invalid Content-Length header.");
    }
    if (declaredLength > maxBytes) {
      throw new WorkerHttpError(
        413,
        "Payload Too Large: Request body exceeds the 25 MiB limit."
      );
    }
  }

  if (!request.body) {
    throw new WorkerHttpError(400, "Request body is empty.");
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (value) {
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel("Payload exceeded maximum size of 25 MiB").catch(() => undefined);
          throw new WorkerHttpError(
            413,
            "Payload Too Large: Request body exceeds the 25 MiB limit."
          );
        }
        chunks.push(value);
      }
    }
  } catch (err: unknown) {
    if (err instanceof WorkerHttpError) {
      throw err;
    }
    throw new WorkerHttpError(400, "Failed to read request body stream.");
  }

  if (totalBytes === 0) {
    throw new WorkerHttpError(400, "Request body cannot be empty.");
  }

  const rawBody = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    rawBody.set(chunk, offset);
    offset += chunk.byteLength;
  }

  try {
    const syntheticRequest = new Request(request.url, {
      method: "POST",
      headers: request.headers,
      body: rawBody,
    });
    return await syntheticRequest.formData();
  } catch {
    throw new WorkerHttpError(400, "Malformed multipart/form-data payload.");
  }
}

export async function validateAndExtractPayload(
  formData: FormData,
  options: { optionalSemester?: boolean } = {}
): Promise<ValidatedSubmissionPayload> {
  const seenKeys = new Set<string>();
  for (const [key] of formData.entries()) {
    if (!PERMITTED_FORM_FIELDS.has(key)) {
      throw new WorkerHttpError(400, `Unexpected form field: ${sanitizeFieldName(key)}.`);
    }
    if (seenKeys.has(key)) {
      throw new WorkerHttpError(
        400,
        `Duplicate form field is not allowed: ${sanitizeFieldName(key)}.`
      );
    }
    seenKeys.add(key);
  }

  // 1. Validate course_id format (6-7 digits) AND membership in the official 127-course catalog
  const rawCourseId = formData.get("course_id");
  if (typeof rawCourseId !== "string") {
    throw new WorkerHttpError(400, "Field 'course_id' is required and must be a string.");
  }
  const courseId = rawCourseId.trim();
  if (
    courseId.length < 6 ||
    courseId.length > 7 ||
    CONTROL_CHARS_REGEX.test(courseId) ||
    !COURSE_ID_REGEX.test(courseId) ||
    !KNOWN_COURSE_IDS.has(courseId)
  ) {
    throw new WorkerHttpError(
      400,
      "Invalid 'course_id'. Course ID must exist in the official course catalog."
    );
  }

  // 2. Validate type
  const rawType = formData.get("type");
  if (typeof rawType !== "string") {
    throw new WorkerHttpError(400, "Field 'type' is required and must be a string.");
  }
  if (!PERMITTED_RESOURCE_TYPES.has(rawType as ResourceType)) {
    throw new WorkerHttpError(
      400,
      "Invalid 'type'. Must be one of: Practice Questions, Summary, Notes, Test Bank, Other."
    );
  }
  const resourceType = rawType as ResourceType;

  // 3. Validate title
  const rawTitle = formData.get("title");
  if (typeof rawTitle !== "string") {
    throw new WorkerHttpError(400, "Field 'title' is required and must be a string.");
  }
  if (CONTROL_CHARS_REGEX.test(rawTitle)) {
    throw new WorkerHttpError(
      400,
      "Field 'title' must not contain line breaks or control characters."
    );
  }
  const title = rawTitle.trim().replace(/[ \t]+/g, " ");
  if (title.length < 3 || title.length > 120 || /[<>\u202a-\u202e\u2066-\u2069]/u.test(title)) {
    throw new WorkerHttpError(
      400,
      "Field 'title' must be between 3 and 120 characters after trimming."
    );
  }

  // 4. Validate semester
  const rawSemester = formData.get("semester") ?? (options.optionalSemester ? "" : null);
  if (typeof rawSemester !== "string") {
    throw new WorkerHttpError(400, "Field 'semester' is required and must be a string.");
  }
  if (CONTROL_CHARS_REGEX.test(rawSemester)) {
    throw new WorkerHttpError(
      400,
      "Field 'semester' must not contain line breaks or control characters."
    );
  }
  const semester = rawSemester.trim().replace(/[ \t]+/g, " ");
  if ((semester.length < 4 && !(options.optionalSemester && semester.length === 0)) || semester.length > 20 || /[<>\u202a-\u202e\u2066-\u2069]/u.test(semester)) {
    throw new WorkerHttpError(
      400,
      "Field 'semester' must be between 4 and 20 characters after trimming."
    );
  }

  // 5. Validate contributor (optional public display handle; never used for authentication)
  let contributor: string | null = null;
  if (formData.has("contributor")) {
    const rawContributor = formData.get("contributor");
    if (rawContributor !== null) {
      if (typeof rawContributor !== "string") {
        throw new WorkerHttpError(400, "Field 'contributor' must be a string if provided.");
      }
      if (CONTROL_CHARS_REGEX.test(rawContributor)) {
        throw new WorkerHttpError(
          400,
          "Field 'contributor' must not contain line breaks or control characters."
        );
      }
      const normalizedContributor = rawContributor.trim().replace(/[ \t]+/g, " ");
      if (normalizedContributor.length > 40 || /[<>\u202a-\u202e\u2066-\u2069]/u.test(normalizedContributor)) {
        throw new WorkerHttpError(
          400,
          "Field 'contributor' must not exceed 40 characters."
        );
      }
      contributor = normalizedContributor.length > 0 ? normalizedContributor : null;
    }
  }

  // 6. Validate turnstile_token
  const rawTurnstileToken = formData.get("turnstile_token");
  if (typeof rawTurnstileToken !== "string") {
    throw new WorkerHttpError(400, "Field 'turnstile_token' is required and must be a string.");
  }
  const turnstileToken = rawTurnstileToken.trim();
  if (
    turnstileToken.length === 0 ||
    turnstileToken.length > 2048 ||
    CONTROL_CHARS_REGEX.test(turnstileToken)
  ) {
    throw new WorkerHttpError(400, "Field 'turnstile_token' is missing or invalid.");
  }

  // 7. Validate file
  const rawFile = formData.get("file");
  if (!(rawFile instanceof File)) {
    throw new WorkerHttpError(400, "Field 'file' is required and must be an uploaded file.");
  }
  if (rawFile.size <= 0) {
    throw new WorkerHttpError(400, "Uploaded file cannot be empty.");
  }
  if (rawFile.size > MAX_BODY_SIZE_BYTES) {
    throw new WorkerHttpError(
      413,
      "Payload Too Large: Uploaded file exceeds the 25 MiB limit."
    );
  }

  const originalName = rawFile.name ? rawFile.name.trim() : "";
  if (originalName.length === 0 || CONTROL_CHARS_REGEX.test(originalName)) {
    throw new WorkerHttpError(400, "Uploaded file must have a valid filename.");
  }

  const extensionMatch = /\.[a-zA-Z0-9]+$/.exec(originalName);
  if (!extensionMatch) {
    throw new WorkerHttpError(
      400,
      "Uploaded file must have a valid extension (.pdf, .docx, .zip, .png, .jpg)."
    );
  }

  const extension = extensionMatch[0].toLowerCase();
  const policy = FILE_TYPE_POLICIES[extension];
  if (!policy) {
    throw new WorkerHttpError(
      400,
      "Unsupported file extension. Permitted extensions are: .pdf, .docx, .zip, .png, .jpg."
    );
  }

  const submittedMime = rawFile.type.split(";")[0].trim().toLowerCase();
  if (!policy.allowedMimes.has(submittedMime)) {
    throw new WorkerHttpError(
      400,
      "File MIME type does not match the permitted type for its file extension."
    );
  }

  let fileBuffer: ArrayBuffer;
  try {
    fileBuffer = await rawFile.arrayBuffer();
  } catch {
    throw new WorkerHttpError(400, "Failed to read uploaded file content.");
  }

  if (fileBuffer.byteLength <= 0) {
    throw new WorkerHttpError(400, "Uploaded file cannot be empty.");
  }
  if (fileBuffer.byteLength > MAX_BODY_SIZE_BYTES) {
    throw new WorkerHttpError(
      413,
      "Payload Too Large: Uploaded file exceeds the 25 MiB limit."
    );
  }

  const fileBytes = new Uint8Array(fileBuffer);
  if (!matchesFileSignature(fileBytes, policy.signature)) {
    throw new WorkerHttpError(
      400,
      "Uploaded file content does not match the expected binary signature for its extension."
    );
  }

  return {
    courseId,
    type: resourceType,
    title,
    semester,
    contributor,
    turnstileToken,
    fileName: originalName,
    fileExtension: extension,
    fileMimeType: policy.canonicalMime,
    fileBytes,
  };
}

function sanitizeFieldName(fieldName: string): string {
  return fieldName.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 32);
}

function matchesFileSignature(bytes: Uint8Array, signature: readonly number[]): boolean {
  if (bytes.byteLength < signature.length) {
    return false;
  }
  for (let i = 0; i < signature.length; i++) {
    if (bytes[i] !== signature[i]) {
      return false;
    }
  }
  return true;
}

export async function verifyTurnstileToken(
  secret: string,
  token: string,
  clientIp: string | null
): Promise<void> {
  const formBody = new URLSearchParams();
  formBody.set("secret", secret);
  formBody.set("response", token);
  if (clientIp && clientIp.trim().length > 0) {
    formBody.set("remoteip", clientIp.trim());
  }

  let response: Response;
  try {
    response = await fetch(TURNSTILE_VERIFY_ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
        "User-Agent": WORKER_USER_AGENT,
      },
      body: formBody.toString(),
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
  } catch {
    throw new WorkerHttpError(
      502,
      "Upstream error while contacting Turnstile verification service."
    );
  }

  if (!response.ok) {
    throw new WorkerHttpError(
      502,
      "Turnstile verification service returned an unexpected HTTP status."
    );
  }

  let data: TurnstileVerifyResponse;
  try {
    data = (await response.json()) as TurnstileVerifyResponse;
  } catch {
    throw new WorkerHttpError(
      502,
      "Received malformed response from Turnstile verification service."
    );
  }

  if (!data || typeof data !== "object" || data.success !== true) {
    throw new WorkerHttpError(403, "Turnstile verification failed.");
  }
}

export function sanitizeFilename(originalFilename: string): string {
  const baseName = originalFilename.split(/[/\\]/).pop() ?? "resource";

  const extMatch = /\.[a-zA-Z0-9]+$/.exec(baseName);
  const ext = extMatch ? extMatch[0].toLowerCase() : "";
  const rawStem = extMatch ? baseName.slice(0, -ext.length) : baseName;

  let sanitizedStem = rawStem
    .replace(/[^a-zA-Z0-9.-]/g, "_")
    .replace(/\.{2,}/g, "_")
    .replace(/^[._-]+|[._-]+$/g, "")
    .slice(0, 100);

  if (sanitizedStem.length === 0) {
    sanitizedStem = "resource";
  }

  return `${sanitizedStem}${ext}`;
}
