import assert from "node:assert/strict";
import test from "node:test";
import {
  directMemberLabel,
  domainSharingProjection,
  duplicateDirectMemberNames,
  linkAccessProjection,
  organizationSharingProjection,
} from "./sharing-projection.ts";

const owner = {
  access: { canManageAccess: true },
  domainOptions: ["anaconda.com"],
  domainView: null,
};
test("domain link access is restricted until the host reports an explicit Page grant", () => {
  const view = domainSharingProjection(owner);
  assert.equal(view.selected, "");
  assert.deepEqual(view.options, [
    { value: "", label: "Restricted", disabled: false },
    { value: "anaconda.com", label: "Anyone at anaconda.com with the link", disabled: false },
  ]);
  assert.equal(
    domainSharingProjection({ ...owner, domainView: { domain: "anaconda.com" } }).selected,
    "anaconda.com",
  );
});
test("a stored company domain grant carries its role, viewer when it names none", () => {
  const at = (domainView) => linkAccessProjection({ ...owner, domainView });
  assert.equal(domainSharingProjection(owner).role, null);
  assert.equal(at(null).role, null);
  assert.equal(at({ domain: "anaconda.com" }).role, "viewer");
  for (const role of ["viewer", "commenter", "editor"]) {
    const view = at({ domain: "anaconda.com", role });
    assert.equal(view.domain, "anaconda.com");
    assert.equal(view.role, role);
    assert.equal(view.organization, null);
  }
  assert.equal(at({ domain: "anaconda.com", role: "owner" }).role, "viewer");
});
test("owner or provider email never invents domain options; nonowners cannot configure link access", () => {
  for (const email of ["owner@gmail.com", "owner@outlook.com", "owner@anaconda.com"]) {
    assert.equal(domainSharingProjection({ access: owner.access, owner: { email } }), null);
  }
  assert.equal(domainSharingProjection({ ...owner, domainOptions: [] }), null);
  assert.equal(domainSharingProjection({ ...owner, access: { canManageAccess: false } }), null);
  assert.equal(domainSharingProjection(undefined), null);
});
test("unavailable stored domains and duplicate host choices cannot create an extra option", () => {
  const view = domainSharingProjection({
    ...owner,
    domainOptions: ["anaconda.com", "anaconda.com"],
    domainView: { domain: "gmail.com" },
  });
  assert.equal(view.selected, "");
  assert.equal(view.options.length, 2);
  assert.equal(
    view.options.some(({ value }) => value === "gmail.com"),
    false,
  );
});
test("a stored company audience the owner cannot prove stays visible, flagged and withdrawable", () => {
  const legacy = {
    ...owner,
    domainOptions: [],
    domainView: { domain: "anaconda.com" },
    domainViewOwnerVerified: false,
  };
  const view = domainSharingProjection(legacy);
  assert.equal(view.selected, "anaconda.com");
  assert.equal(view.unverified, true);
  assert.equal(view.expired, null);
  assert.deepEqual(view.options, [
    { value: "", label: "Restricted", disabled: false },
    { value: "anaconda.com", label: "Anyone at anaconda.com with the link", disabled: true },
  ]);
  const proven = domainSharingProjection({
    ...owner,
    domainView: { domain: "anaconda.com" },
    domainViewOwnerVerified: true,
  });
  assert.equal(proven.unverified, false);
  assert.equal(proven.selected, "anaconda.com");
  // Without the host's flag, an unoffered stored domain is not surfaced.
  assert.equal(
    domainSharingProjection({
      ...owner,
      domainOptions: [],
      domainView: { domain: "anaconda.com" },
    }),
    null,
  );
  assert.equal(domainSharingProjection({ ...legacy, access: { canManageAccess: false } }), null);
});
test("expired company proof keeps the company choice visible but disabled; missing proof shows nothing", () => {
  const expired = domainSharingProjection({
    ...owner,
    domainOptions: [],
    domainProof: { "anaconda.com": "expired" },
  });
  assert.equal(expired.selected, "");
  assert.equal(expired.expired, "anaconda.com");
  assert.equal(expired.unverified, false);
  assert.deepEqual(expired.options, [
    { value: "", label: "Restricted", disabled: false },
    { value: "anaconda.com", label: "Anyone at anaconda.com with the link", disabled: true },
  ]);
  const storedExpired = domainSharingProjection({
    ...owner,
    domainOptions: [],
    domainProof: { "anaconda.com": "expired" },
    domainView: { domain: "anaconda.com" },
    domainViewOwnerVerified: false,
  });
  assert.equal(storedExpired.selected, "anaconda.com");
  assert.equal(storedExpired.expired, "anaconda.com");
  assert.equal(storedExpired.unverified, true);
  assert.equal(storedExpired.options.length, 2);
  assert.equal(
    domainSharingProjection({
      ...owner,
      domainOptions: [],
      domainProof: { "anaconda.com": "missing" },
    }),
    null,
  );
  const verified = domainSharingProjection({
    ...owner,
    domainProof: { "anaconda.com": "verified" },
  });
  assert.equal(verified.expired, null);
  assert.equal(verified.options[1].disabled, false);
});

const acme = { id: "org-acme", name: "Acme Research" };
const organizationOwner = {
  access: { canManageAccess: true },
  domainOptions: [],
  domainView: null,
  organizationOptions: [acme],
  organizationProof: { [acme.id]: "verified" },
  organizationAccess: null,
};
test("organization link access offers only proven organizations, keyed so no domain can collide", () => {
  const view = organizationSharingProjection(organizationOwner);
  assert.equal(view.selected, "");
  assert.deepEqual(view.options, [
    {
      value: "org:org-acme",
      label: "Anyone in Acme Research with the link",
      disabled: false,
      id: acme.id,
    },
  ]);
  assert.equal(
    organizationSharingProjection({
      ...organizationOwner,
      organizationOptions: [{ id: "a:b", name: "Colon" }],
    }).options[0].value,
    "org:a%3Ab",
  );
  for (const value of [
    { ...organizationOwner, organizationOptions: [] },
    { ...organizationOwner, organizationOptions: undefined },
    { ...organizationOwner, organizationOptions: [{ id: "", name: "x" }, { id: "y" }] },
    { ...organizationOwner, access: { canManageAccess: false } },
  ])
    assert.equal(organizationSharingProjection(value), null);
  assert.equal(
    organizationSharingProjection({
      ...organizationOwner,
      organizationOptions: [acme, { ...acme, name: "Again" }],
    }).options.length,
    1,
  );
});
test("a stored organization the owner can't prove stays visible, flagged and withdrawable", () => {
  const stored = { ...acme, role: "editor" };
  const proven = organizationSharingProjection({
    ...organizationOwner,
    organizationAccess: stored,
    organizationAccessOwnerVerified: true,
  });
  assert.equal(proven.selected, "org:org-acme");
  assert.deepEqual(proven.stored, stored);
  assert.equal(proven.unverified, false);
  for (const [proof, expired] of [
    ["expired", acme.name],
    ["missing", null],
  ]) {
    const lapsed = organizationSharingProjection({
      ...organizationOwner,
      organizationOptions: [],
      organizationProof: { [acme.id]: proof },
      organizationAccess: stored,
      organizationAccessOwnerVerified: false,
    });
    assert.equal(lapsed.selected, "org:org-acme");
    assert.equal(lapsed.unverified, true);
    assert.equal(lapsed.expired, expired);
    assert.equal(lapsed.options[0].disabled, true);
  }
});
test("one Link access control lists Restricted, organizations, then domains, one kind at a time", () => {
  const both = {
    ...organizationOwner,
    domainOptions: ["anaconda.com"],
    domainProof: { "anaconda.com": "verified" },
  };
  const open = linkAccessProjection(both);
  assert.deepEqual(
    open.options.map(({ value, kind, disabled }) => [value, kind, disabled]),
    [
      ["", undefined, false],
      ["org:org-acme", "organization", false],
      ["anaconda.com", "domain", false],
    ],
  );
  assert.equal(open.selected, "");
  const organizationSet = linkAccessProjection({
    ...both,
    organizationAccess: { ...acme, role: "commenter" },
    organizationAccessOwnerVerified: true,
  });
  assert.equal(organizationSet.selected, "org:org-acme");
  assert.deepEqual(organizationSet.organization, { ...acme, role: "commenter" });
  assert.equal(organizationSet.options.find(({ kind }) => kind === "domain").disabled, true);
  const domainSet = linkAccessProjection({
    ...both,
    domainView: { domain: "anaconda.com" },
    domainViewOwnerVerified: true,
  });
  assert.equal(domainSet.selected, "anaconda.com");
  assert.equal(domainSet.domain, "anaconda.com");
  assert.equal(domainSet.options.find(({ kind }) => kind === "organization").disabled, true);
  assert.equal(linkAccessProjection({ access: { canManageAccess: true } }), null);
  assert.deepEqual(
    linkAccessProjection({
      ...organizationOwner,
      organizationOptions: [],
      organizationProof: { [acme.id]: "expired" },
      organizationAccess: { ...acme, role: "viewer" },
      organizationAccessOwnerVerified: false,
    }).expired,
    { kind: "organization", name: acme.name },
  );
});

test("blank legacy names fall back to an account reference and named rows stay bounded", () => {
  const principal = "user:authsu:cccccccc-0000-4000-8000-000000000009";
  assert.deepEqual(directMemberLabel(principal, { displayName: "  " }), {
    label: "Account cccccccc-0000-4000-8000-000000000009",
    detail: "",
  });
  assert.deepEqual(directMemberLabel(principal, { displayName: principal }), {
    label: "Account cccccccc-0000-4000-8000-000000000009",
    detail: "",
  });
  assert.equal(directMemberLabel(principal, { displayName: "n".repeat(200) }).label.length, 128);
});

test("unique named members omit account references unless disambiguation is requested", () => {
  const principal = "user:authsu:06006509-12e6-4071-8387-e5721df0beaa";
  const unique = directMemberLabel(principal, { displayName: "Jean Du Plessis" });
  assert.deepEqual(unique, {
    label: "Jean Du Plessis",
    detail: "",
  });
  assert.equal("actionLabel" in unique, false);
  assert.equal("title" in unique, false);

  const disambiguated = directMemberLabel(
    principal,
    { displayName: "Jean Du Plessis" },
    { disambiguate: true },
  );
  assert.deepEqual(disambiguated, {
    label: "Jean Du Plessis",
    actionLabel: "Jean Du Plessis, Account 06006509-12e6-4071-8387-e5721df0beaa",
    title: "Jean Du Plessis, Account 06006509-12e6-4071-8387-e5721df0beaa",
    detail: "Account 06006509-12e6-4071-8387-e5721df0beaa",
  });

  const withEmail = directMemberLabel(principal, {
    displayName: "Jean Du Plessis",
    email: "jean@example.com",
  });
  assert.deepEqual(withEmail, {
    label: "Jean Du Plessis",
    detail: "jean@example.com",
  });

  const disambiguatedWithEmail = directMemberLabel(
    principal,
    { displayName: "Jean Du Plessis", email: "jean@example.com" },
    { disambiguate: true },
  );
  assert.deepEqual(disambiguatedWithEmail, {
    label: "Jean Du Plessis",
    actionLabel: "Jean Du Plessis, jean@example.com",
    title: "Jean Du Plessis, jean@example.com",
    detail: "jean@example.com",
  });
});

test("duplicateDirectMemberNames detects case-insensitive collisions including the owner", () => {
  const longPrefix = "a".repeat(128);
  const duplicates = duplicateDirectMemberNames([
    { principal: "user:authsu:owner", displayName: "Kyle Kelley" },
    { principal: "user:authsu:1", displayName: "  kyle kelley " },
    { principal: "user:authsu:2", displayName: "Alex" },
    { principal: "user:authsu:3", displayName: "ALEX" },
    { principal: "user:authsu:4", displayName: "Jean Du Plessis" },
    { principal: "user:authsu:5", displayName: "   " },
    { principal: "user:authsu:6", displayName: "   " },
    { principal: "user:authsu:7", displayName: "user:authsu:7" },
    { principal: "user:authsu:7", displayName: "user:authsu:7" },
    { principal: "user:authsu:8", displayName: `${longPrefix}1` },
    { principal: "user:authsu:9", displayName: `${longPrefix}2` },
  ]);
  assert.deepEqual([...duplicates].sort(), [longPrefix, "alex", "kyle kelley"]);

  const principal = "user:authsu:4dfe774d-a9a5-4bb0-a280-f2a64964f6c5";
  assert.deepEqual(
    directMemberLabel(
      principal,
      { displayName: "Jean Du Plessis" },
      { duplicateNames: duplicates },
    ),
    { label: "Jean Du Plessis", detail: "" },
  );
  assert.deepEqual(
    directMemberLabel(principal, { displayName: "Alex" }, { duplicateNames: duplicates }),
    {
      label: "Alex",
      actionLabel: "Alex, Account 4dfe774d-a9a5-4bb0-a280-f2a64964f6c5",
      title: "Alex, Account 4dfe774d-a9a5-4bb0-a280-f2a64964f6c5",
      detail: "Account 4dfe774d-a9a5-4bb0-a280-f2a64964f6c5",
    },
  );
});
