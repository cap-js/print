const cds = require("@sap/cds");
const path = require("path");
const app = path.join(__dirname, "../bookshop/");
const { test, GET } = cds.test(app);

// Security regression tests for the PrintServiceFiles value-help READ handler.
// The handler must only resolve entities that are (a) @PDF.Printable and
// (b) exposed by the same service that owns the invoked PrintServiceFiles
// value help. Otherwise a caller could read file/label metadata of entities
// behind stronger authorization (e.g. the admin-only AdminService.Books) or
// of raw, unexposed persistence-level entities.
describe("Print files VH security (authorization scoping)", () => {
  beforeEach(async () => {
    await test.data.reset();
  });

  it("rejects an entity from a different service than the one owning the VH", async () => {
    // Anonymous caller hits the unprotected CatalogService value help but
    // names the admin-only AdminService.Books entity.
    const response = await GET(
      "/odata/v4/catalog/PrintServiceFiles?$filter=entity eq 'AdminService.Books' and entityKey1 eq '207'&$top=100",
    ).catch((err) => err.response);

    expect(response.status).toBe(403);
    expect(response.data?.value).toBeUndefined();
  });

  it("rejects a raw persistence-level (non-exposed) entity", async () => {
    const response = await GET(
      "/odata/v4/catalog/PrintServiceFiles?$filter=entity eq 'sap.capire.bookshop.Books' and entityKey1 eq '207'&$top=100",
    ).catch((err) => err.response);

    expect(response.status).toBe(403);
    expect(response.data?.value).toBeUndefined();
  });

  it("rejects a same-service entity that is not @PDF.Printable", async () => {
    // Genres is exposed by CatalogService but is not print-enabled.
    const response = await GET(
      "/odata/v4/catalog/PrintServiceFiles?$filter=entity eq 'CatalogService.Genres' and entityKey1 eq '11'&$top=100",
    ).catch((err) => err.response);

    expect(response.status).toBe(403);
    expect(response.data?.value).toBeUndefined();
  });

  it("surfaces the 403 through the host-service redirect with the entity name substituted", async () => {
    // Pins the cds-plugin.js redirect error handling: the client-error status
    // must be preserved (not masked as 500) and the i18n {0} placeholder must
    // be substituted with the entity name rather than leaked literally.
    const response = await GET(
      "/odata/v4/catalog/PrintServiceFiles?$filter=entity eq 'AdminService.Books' and entityKey1 eq '207'&$top=100",
    ).catch((err) => err.response);

    expect(response.status).toBe(403);
    expect(response.data?.error?.message).toContain("AdminService.Books");
    expect(response.data?.error?.message).not.toContain("{0}");
  });

  it("still serves the legitimate same-service, printable entity", async () => {
    const response = await GET(
      "/odata/v4/catalog/PrintServiceFiles?$filter=entity eq 'CatalogService.Books' and entityKey1 eq '207'&$top=100",
    );

    expect(response.status).toBe(200);
    expect(response.data.value.length).toBe(2);
  });
});
