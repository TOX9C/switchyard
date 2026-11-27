import assert from "node:assert/strict";
import { test } from "node:test";
import { accountId, modelId, providerId } from "../../src/domain/ids.ts";
import { createAccount } from "../../src/domain/account.ts";
import { createAccountState, createModelState } from "../../src/domain/state.ts";

test("id constructors reject empty values", () => {
	assert.throws(() => providerId(""), /provider id/);
	assert.throws(() => accountId("  "), /account id/);
	assert.throws(() => modelId(""), /model id/);
});

test("createAccount validates required fields", () => {
	assert.throws(
		() => createAccount({ id: "a", provider: "p", label: "", secret: "sealed" }),
		/account label/,
	);
	assert.throws(
		() => createAccount({ id: "a", provider: "p", label: "label", secret: "" }),
		/sealed secret/,
	);
});

test("createAccountState copies the model map", () => {
	const model = modelId("provider/model");
	const state = createModelState({ reason: "quota", backoffLevel: 2 });
	const input = new Map([[model, state]]);
	const accountState = createAccountState({ models: input });
	assert.notEqual(accountState.models, input);
	assert.deepEqual(accountState.models.get(model), state);
});
