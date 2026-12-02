import type { McpServer } from "@modelcontextprotocol/server";
import { DEFAULT_PAGE_SIZE, FETCH_ALL_PAGE_SIZE, ResponseFormat } from "../constants.js";
import {
  type AccountDetail,
  AccountDetailSchema,
  AccountMutationOutput,
  type CreateAccountInput,
  CreateAccountSchema,
  type DeleteAccountInput,
  DeleteAccountOutput,
  DeleteAccountSchema,
  type GetAccountInput,
  GetAccountSchema,
  type ListAccountsInput,
  ListAccountsOutput,
  ListAccountsSchema,
  type UpdateAccountInput,
  UpdateAccountSchema
} from "../schemas/accounts.js";
import { asNumber, fetchAllPages, fortnoxRequest } from "../services/api.js";
import {
  buildErrorResponse,
  buildPaginationMeta,
  buildToolResponse,
  formatDetailMarkdown,
  formatListMarkdown
} from "../services/formatters.js";
import { mcpSchema } from "../services/mcpSchema.js";

// API response types
interface FortnoxAccount {
  Number: number;
  Description: string;
  Active?: boolean;
  VATCode?: string;
  BalanceBroughtForward?: number;
  BalanceCarriedForward?: number;
  CostCenterSettings?: string;
  ProjectSettings?: string;
  SRU?: number;
  Year?: number;
  "@url"?: string;
}

interface FortnoxAccountListItem {
  Number: number;
  Description: string;
  Active?: boolean;
  "@url"?: string;
}

interface AccountListResponse {
  Accounts: FortnoxAccountListItem[];
  MetaInformation?: {
    "@TotalResources": number;
    "@TotalPages": number;
    "@CurrentPage": number;
  };
}

interface AccountResponse {
  Account: FortnoxAccount;
}

/**
 * Fortnox's `GET /3/accounts` accepts only `limit`, `page`, `financialyear`,
 * `sru`, `lastmodified` and `sortby`/`sortorder` — every filter parameter is
 * rejected with `400 Ogiltig parameter i anropet` (verified live against
 * account numbers, `find`, `description`, `fromaccount` and `toaccount`). The
 * filters the tool advertises are therefore applied here, after fetching.
 */
export function filterAccounts<T extends { Number: number; Description: string }>(
  accounts: T[],
  filter: {
    search_description?: string | undefined;
    from_account?: number | undefined;
    to_account?: number | undefined;
  }
): T[] {
  const needle = filter.search_description?.trim().toLowerCase();
  return accounts.filter((account) => {
    if (filter.from_account !== undefined && account.Number < filter.from_account) return false;
    if (filter.to_account !== undefined && account.Number > filter.to_account) return false;
    if (needle && !account.Description.toLowerCase().includes(needle)) return false;
    return true;
  });
}

/**
 * Map a Fortnox account onto the published detail shape.
 *
 * Fortnox types `SRU` as a number while the tool's output schema has always
 * declared `sru_code` as `string | null`; the mismatch made every
 * `fortnox_get_account` call fail output validation, because the whole chart
 * carries an SRU code. Coerce here rather than widening the published
 * contract. Balances go through `asNumber` for the same reason.
 */
export function toAccountDetail(account: FortnoxAccount): AccountDetail {
  return {
    account_number: account.Number,
    description: account.Description,
    active: account.Active ?? true,
    vat_code:
      account.VATCode === undefined || account.VATCode === null ? null : String(account.VATCode),
    balance_brought_forward: asNumber(account.BalanceBroughtForward),
    balance_carried_forward: asNumber(account.BalanceCarriedForward),
    cost_center_settings:
      account.CostCenterSettings === undefined || account.CostCenterSettings === null
        ? null
        : String(account.CostCenterSettings),
    project_settings:
      account.ProjectSettings === undefined || account.ProjectSettings === null
        ? null
        : String(account.ProjectSettings),
    sru_code: account.SRU === undefined || account.SRU === null ? null : String(account.SRU),
    year: account.Year === undefined || account.Year === null ? null : asNumber(account.Year)
  };
}

/**
 * Register all account-related tools
 */
export function registerAccountTools(server: McpServer): void {
  // List accounts
  server.registerTool(
    "fortnox_list_accounts",
    {
      title: "List Fortnox Accounts",
      description: `Chart of accounts, filterable by description or an account-number range; paginated.`,
      inputSchema: mcpSchema(ListAccountsSchema),
      outputSchema: mcpSchema(ListAccountsOutput),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true
      }
    },
    async (params: ListAccountsInput) => {
      try {
        const page = params.page ?? 1;
        const limit = params.limit ?? DEFAULT_PAGE_SIZE;
        const hasFilters =
          params.search_description !== undefined ||
          params.from_account !== undefined ||
          params.to_account !== undefined;

        let accounts: FortnoxAccountListItem[];
        let total: number;

        if (!hasFilters) {
          const response = await fortnoxRequest<AccountListResponse>(
            "/3/accounts",
            "GET",
            undefined,
            { limit, page }
          );
          accounts = response.Accounts || [];
          total = response.MetaInformation?.["@TotalResources"] ?? accounts.length;
        } else {
          if (
            params.from_account !== undefined &&
            params.to_account !== undefined &&
            params.from_account > params.to_account
          ) {
            throw new Error(
              `from_account (${params.from_account}) must be less than or equal to to_account (${params.to_account}).`
            );
          }

          // Fortnox cannot filter this endpoint, so read the whole chart and
          // filter locally before paginating the result set.
          const fetched = await fetchAllPages<FortnoxAccountListItem, AccountListResponse>(
            "/3/accounts",
            {},
            (response) => response.Accounts ?? [],
            (response) =>
              response.MetaInformation?.["@TotalResources"] ?? response.Accounts?.length ?? 0,
            { pageSize: FETCH_ALL_PAGE_SIZE, delayBetweenPages: 0 }
          );
          const filtered = filterAccounts(fetched.items, params);
          const start = (page - 1) * limit;
          accounts = filtered.slice(start, start + limit);
          total = filtered.length;
        }

        const output = {
          ...buildPaginationMeta(total, page, limit, accounts.length),
          accounts: accounts.map((a) => ({
            account_number: a.Number,
            description: a.Description,
            active: a.Active ?? true
          }))
        };

        let textContent: string;
        if (params.response_format === ResponseFormat.JSON) {
          textContent = JSON.stringify(output, null, 2);
        } else {
          textContent = formatListMarkdown(
            "Chart of Accounts",
            accounts,
            total,
            page,
            limit,
            (a) => `- **${a.Number}**: ${a.Description}${a.Active === false ? " *(inactive)*" : ""}`
          );
        }

        return buildToolResponse(textContent, output);
      } catch (error) {
        return buildErrorResponse(error);
      }
    }
  );

  // Get single account
  server.registerTool(
    "fortnox_get_account",
    {
      title: "Get Fortnox Account",
      description: `One account from the chart of accounts: description, VAT code, cost-centre and project settings, SRU code and balances.`,
      inputSchema: mcpSchema(GetAccountSchema),
      outputSchema: mcpSchema(AccountDetailSchema),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true
      }
    },
    async (params: GetAccountInput) => {
      try {
        const response = await fortnoxRequest<AccountResponse>(
          `/3/accounts/${params.account_number}`
        );
        const account = response.Account;

        const output = toAccountDetail(account);

        let textContent: string;
        if (params.response_format === ResponseFormat.JSON) {
          textContent = JSON.stringify(output, null, 2);
        } else {
          textContent = formatDetailMarkdown(`Account ${account.Number}`, [
            { label: "Account Number", value: account.Number },
            { label: "Description", value: account.Description },
            { label: "Active", value: account.Active },
            { label: "VAT Code", value: account.VATCode },
            { label: "Opening Balance", value: account.BalanceBroughtForward },
            { label: "Closing Balance", value: account.BalanceCarriedForward },
            { label: "Cost Center", value: account.CostCenterSettings },
            { label: "Project", value: account.ProjectSettings },
            { label: "SRU Code", value: account.SRU }
          ]);
        }

        return buildToolResponse(textContent, output);
      } catch (error) {
        return buildErrorResponse(error);
      }
    }
  );

  // Create account
  server.registerTool(
    "fortnox_create_account",
    {
      title: "Create Fortnox Account",
      description: `Create an account in the chart of accounts. Account numbers are 1000-9999 and a description is required; fails if the number already exists.`,
      inputSchema: mcpSchema(CreateAccountSchema),
      outputSchema: mcpSchema(AccountMutationOutput),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true
      }
    },
    async (params: CreateAccountInput) => {
      try {
        const accountData: Record<string, unknown> = {
          Number: params.account_number,
          Description: params.description
        };

        if (params.vat_code) accountData.VATCode = params.vat_code;
        accountData.Active = params.active ?? true;
        if (params.cost_center_settings)
          accountData.CostCenterSettings = params.cost_center_settings;
        if (params.project_settings) accountData.ProjectSettings = params.project_settings;
        if (params.sru_code !== undefined) accountData.SRU = params.sru_code;

        const response = await fortnoxRequest<AccountResponse>("/3/accounts", "POST", {
          Account: accountData
        });
        const account = response.Account;

        const output = {
          success: true,
          message: `Account ${account.Number} created successfully`,
          account_number: account.Number,
          description: account.Description
        };

        let textContent: string;
        if (params.response_format === ResponseFormat.JSON) {
          textContent = JSON.stringify(output, null, 2);
        } else {
          textContent =
            `# Account Created\n\n` +
            `**Account Number**: ${account.Number}\n` +
            `**Description**: ${account.Description}\n\n` +
            `Account has been successfully created.`;
        }

        return buildToolResponse(textContent, output);
      } catch (error) {
        return buildErrorResponse(error);
      }
    }
  );

  // Update account
  server.registerTool(
    "fortnox_update_account",
    {
      title: "Update Fortnox Account",
      description: `Update an account's description, VAT code, active flag, cost-centre/project settings or SRU code.`,
      inputSchema: mcpSchema(UpdateAccountSchema),
      outputSchema: mcpSchema(AccountMutationOutput),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true
      }
    },
    async (params: UpdateAccountInput) => {
      try {
        const accountData: Record<string, unknown> = {};

        if (params.description) accountData.Description = params.description;
        if (params.vat_code) accountData.VATCode = params.vat_code;
        if (params.active !== undefined) accountData.Active = params.active;
        if (params.cost_center_settings)
          accountData.CostCenterSettings = params.cost_center_settings;
        if (params.project_settings) accountData.ProjectSettings = params.project_settings;

        const response = await fortnoxRequest<AccountResponse>(
          `/3/accounts/${params.account_number}`,
          "PUT",
          { Account: accountData }
        );
        const account = response.Account;

        const output = {
          success: true,
          message: `Account ${account.Number} updated successfully`,
          account_number: account.Number,
          description: account.Description
        };

        let textContent: string;
        if (params.response_format === ResponseFormat.JSON) {
          textContent = JSON.stringify(output, null, 2);
        } else {
          textContent =
            `# Account Updated\n\n` +
            `**Account Number**: ${account.Number}\n` +
            `**Description**: ${account.Description}\n\n` +
            `Account has been successfully updated.`;
        }

        return buildToolResponse(textContent, output);
      } catch (error) {
        return buildErrorResponse(error);
      }
    }
  );

  // Delete account
  server.registerTool(
    "fortnox_delete_account",
    {
      title: "Delete Fortnox Account",
      description: `Delete an account from the chart of accounts. Cannot be undone, and only accounts without transactions can be removed.`,
      inputSchema: mcpSchema(DeleteAccountSchema),
      outputSchema: mcpSchema(DeleteAccountOutput),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true
      }
    },
    async (params: DeleteAccountInput) => {
      try {
        await fortnoxRequest(`/3/accounts/${params.account_number}`, "DELETE");

        const output = {
          success: true,
          message: `Account ${params.account_number} deleted successfully`
        };

        return buildToolResponse(
          `# Account Deleted\n\nAccount **${params.account_number}** has been successfully deleted.`,
          output
        );
      } catch (error) {
        return buildErrorResponse(error);
      }
    }
  );
}
