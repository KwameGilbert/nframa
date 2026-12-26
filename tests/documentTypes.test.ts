import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { api, auth, expectStatus } from "./helpers/api.js";
import { createSignedInAdmin, loginAsSuperAdmin, signUpByPhone } from "./helpers/actors.js";
import { trackForCleanup } from "./helpers/cleanup.js";

// Every type these tests create is optional (isRequired: false), and none is ever made required: tests run
// concurrently against a shared database, and a new required type would make every driver approval in
// every other test file fail for a missing document.

let superAdmin: Awaited<ReturnType<typeof loginAsSuperAdmin>>;
let manager: Awaited<ReturnType<typeof createSignedInAdmin>>; // verification: every action
let reviewer: Awaited<ReturnType<typeof createSignedInAdmin>>; // verification: read + update only

type DocumentType = {
  id: number;
  code: string;
  name: string;
  description: string | null;
  hasExpiry: boolean;
  isRequired: boolean;
  deletedAt: string | null;
};

// "Police Clearance Report 3F2A9C" — a suffix keeps names and codes unique across runs.
function uniqueName(base = "Police Clearance Report") {
  return `${base} ${randomUUID().slice(0, 6).toUpperCase()}`;
}

async function createType(body: Record<string, unknown> = {}): Promise<DocumentType> {
  const res = await api
    .post("/document-types")
    .set(auth(manager.token))
    .send({ name: uniqueName(), isRequired: false, ...body });
  expectStatus(res, 201);
  trackForCleanup("documentTypes", { id: res.body.data.id });
  return res.body.data;
}

async function listTypes(token: string, query = ""): Promise<DocumentType[]> {
  const res = await api.get(`/document-types${query}`).set(auth(token));
  expectStatus(res, 200);
  return res.body.data;
}

function fakeFile(filename: string) {
  return Buffer.from(`fake file contents for ${filename}`);
}

function upload(token: string, typeId: number) {
  return api
    .post(`/driver/verification/${typeId}`)
    .set(auth(token))
    .attach("file", fakeFile("document.pdf"), "document.pdf");
}

beforeAll(async () => {
  superAdmin = await loginAsSuperAdmin();
  [manager, reviewer] = await Promise.all([
    createSignedInAdmin(superAdmin.token, {
      verification: { create: true, read: true, update: true, delete: true },
    }),
    createSignedInAdmin(superAdmin.token, { verification: { read: true, update: true } }),
  ]);
});

describe("POST /document-types", () => {
  it("adds a type, deriving its code from the name, and lists it for drivers", async () => {
    const name = uniqueName("Ghana Card (back)");
    const type = await createType({ name, description: "The back of your Ghana Card" });

    expect(type).toMatchObject({
      code: name
        .toUpperCase()
        .replace(/[^A-Z0-9]+/g, "_")
        .replace(/_$/, ""),
      name,
      description: "The back of your Ghana Card",
      hasExpiry: false,
      isRequired: false,
      deletedAt: null,
    });

    const driver = await signUpByPhone("driver");
    expect((await listTypes(driver.token)).map((t) => t.id)).toContain(type.id);
  });

  it("keeps an explicit code and refuses a second type with the same one", async () => {
    const code = `PERMIT_${randomUUID().slice(0, 6).toUpperCase()}`;
    const type = await createType({ code, hasExpiry: true });
    expect(type).toMatchObject({ code, hasExpiry: true });

    const res = await api
      .post("/document-types")
      .set(auth(manager.token))
      .send({ code, name: uniqueName(), isRequired: false });
    expectStatus(res, 409);
    expect(res.body.error).toBe(`A document type with code ${code} already exists`);
  });

  it("rejects a code that isn't capitals, digits and underscores", async () => {
    const res = await api
      .post("/document-types")
      .set(auth(manager.token))
      .send({ code: "police-report", name: uniqueName(), isRequired: false });
    expectStatus(res, 400);
  });

  it("needs verification: create", async () => {
    const res = await api
      .post("/document-types")
      .set(auth(reviewer.token))
      .send({ name: uniqueName(), isRequired: false });
    expectStatus(res, 403);
  });
});

describe("PATCH /document-types/:documentTypeId", () => {
  it("changes the name, description and expiry, but never the code", async () => {
    const type = await createType();
    const name = uniqueName("Tax Clearance Certificate");

    const res = await api
      .patch(`/document-types/${type.id}`)
      .set(auth(manager.token))
      .send({ name, description: null, hasExpiry: true, code: "SOMETHING_ELSE" });
    expectStatus(res, 200);
    expect(res.body.data).toMatchObject({
      id: type.id,
      code: type.code,
      name,
      description: null,
      hasExpiry: true,
      isRequired: false,
    });
  });

  it("refuses an empty body", async () => {
    const type = await createType();
    expectStatus(
      await api.patch(`/document-types/${type.id}`).set(auth(manager.token)).send({}),
      400,
    );
  });

  it("returns 404 for an unknown type", async () => {
    const res = await api
      .patch("/document-types/999999999")
      .set(auth(manager.token))
      .send({ hasExpiry: true });
    expectStatus(res, 404);
  });

  it("needs verification: update", async () => {
    const type = await createType();
    const driver = await signUpByPhone("driver");
    const res = await api
      .patch(`/document-types/${type.id}`)
      .set(auth(driver.token))
      .send({ hasExpiry: true });
    expectStatus(res, 403);
  });
});

describe("DELETE /document-types/:documentTypeId", () => {
  it("removes a type from the list but keeps it for admins asking for removed ones", async () => {
    const type = await createType();

    const res = await api.delete(`/document-types/${type.id}`).set(auth(manager.token));
    expectStatus(res, 200);
    expect(res.body.data.deletedAt).not.toBeNull();

    expect((await listTypes(manager.token)).map((t) => t.id)).not.toContain(type.id);
    const withRemoved = await listTypes(manager.token, "?includeRemoved=true");
    expect(withRemoved.find((t) => t.id === type.id)?.deletedAt).not.toBeNull();

    expectStatus(await api.delete(`/document-types/${type.id}`).set(auth(manager.token)), 404);
    expectStatus(
      await api
        .patch(`/document-types/${type.id}`)
        .set(auth(manager.token))
        .send({ hasExpiry: true }),
      404,
    );
  });

  it("stops drivers uploading the type, and frees its code", async () => {
    const type = await createType();
    expectStatus(await api.delete(`/document-types/${type.id}`).set(auth(manager.token)), 200);

    const driver = await signUpByPhone("driver");
    expectStatus(await upload(driver.token, type.id), 400);

    const reused = await createType({ code: type.code });
    expect(reused.id).not.toBe(type.id);
  });

  it("keeps a document already filed under it, but stops it holding up the driver's approval", async () => {
    const [optional, requiredTypes] = await Promise.all([
      createType(),
      listTypes(manager.token).then((types) => types.filter((t) => t.isRequired)),
    ]);

    const driver = await signUpByPhone("driver");
    expectStatus(
      await api.post("/driver").set(auth(driver.token)).send({ userId: driver.userId }),
      201,
    );
    trackForCleanup("carOwnerProfiles", { userId: driver.userId });

    // Every required document verified, plus one of the optional type left pending.
    for (const type of requiredTypes) {
      const res = await upload(driver.token, type.id);
      expectStatus(res, 201);
      trackForCleanup("verificationDocuments", { id: res.body.data.id });
      expectStatus(
        await api
          .patch(`/admin/verification/document/${res.body.data.id}`)
          .set(auth(reviewer.token))
          .send({ status: "VERIFIED" }),
        200,
      );
    }
    const pending = await upload(driver.token, optional.id);
    expectStatus(pending, 201);
    trackForCleanup("verificationDocuments", { id: pending.body.data.id });

    const approve = () =>
      api
        .patch(`/admin/driver/${driver.userId}/verification`)
        .set(auth(reviewer.token))
        .send({ verificationStatus: "approved" });

    expectStatus(await approve(), 400);
    expectStatus(await api.delete(`/document-types/${optional.id}`).set(auth(manager.token)), 200);
    expectStatus(await approve(), 200);

    const own = await api.get("/driver/verification").set(auth(driver.token));
    expect(own.body.data.map((d: { id: string }) => d.id)).toContain(pending.body.data.id);
  });

  it("needs verification: delete", async () => {
    const type = await createType();
    expectStatus(await api.delete(`/document-types/${type.id}`).set(auth(reviewer.token)), 403);
  });
});

describe("GET /document-types?includeRemoved=true", () => {
  it("needs verification: read", async () => {
    const driver = await signUpByPhone("driver");
    expectStatus(await api.get("/document-types?includeRemoved=true").set(auth(driver.token)), 403);
  });
});
