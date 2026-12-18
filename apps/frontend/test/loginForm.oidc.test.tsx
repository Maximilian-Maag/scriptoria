// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { LoginForm } from "../src/app/login/LoginForm";

/**
 * FA-01.2 — the OIDC button exists exactly when the deployment configured a
 * provider, and the failure slug a failed callback appends becomes a sentence
 * rather than being rendered as given (it is a query parameter).
 */

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
}));

afterEach(cleanup);

function renderForm(props: Parameters<typeof LoginForm>[0]) {
  const client = new QueryClient();
  return render(
    <QueryClientProvider client={client}>
      <LoginForm {...props} />
    </QueryClientProvider>,
  );
}

describe("LoginForm", () => {
  it("offers password sign-in only when OIDC is not configured", () => {
    renderForm({ oidc: null, initialError: null });

    expect(screen.getByRole("button", { name: "Sign in" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: /sign in with/i })).toBeNull();
  });

  it("offers the provider's sign-in when OIDC is configured", () => {
    renderForm({ oidc: { label: "Company SSO" }, initialError: null });

    const link = screen.getByRole("link", { name: "Sign in with Company SSO" });
    expect(link.getAttribute("href")).toBe("/api/oidc/start");
    // Password login stays: OIDC is optional, never the only way in.
    expect(screen.getByRole("button", { name: "Sign in" })).toBeTruthy();
  });

  it("announces a failed single sign-on attempt as an alert", () => {
    renderForm({
      oidc: { label: "SSO" },
      initialError: "Single sign-on did not complete. Please try again.",
    });

    expect(screen.getByRole("alert").textContent).toBe(
      "Single sign-on did not complete. Please try again.",
    );
  });
});
