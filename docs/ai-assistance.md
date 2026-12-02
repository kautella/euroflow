# AI assistance

AI assistance is optional and disabled until a household administrator
explicitly selects the supported OpenAI provider and configures it. M5 supports
the OpenAI Responses API at the fixed endpoint `api.openai.com`; it does not
accept custom API URLs or proxy hosts. The household chooses a model ID and
supplies an OpenAI API key in **AI insights → Provider configuration**.
The API key is encrypted with Euroflow's existing household secret store. It is
never returned to the browser or written to application logs. Disabling AI
deletes the stored key and model configuration.

Euroflow makes no AI provider request during startup, sign-in, page loading,
preview generation, or configuration. A local server preview shows the exact
context. It is bound to the member's current session and configuration, expires
after five minutes, and is rejected if the provider/model, credential, selected
transactions, or category list changes before confirmation. The preview can be
used for one provider request only; repeated submissions are rejected as
already in progress or consumed, without repeating egress. Preview fields and
selection IDs are cleared after completion or failure, and expired previews are
purged periodically.
The assistant sends only the typed question, selected transactions' dates,
amounts, currency, payee names and memo, and (for categorization only) available
category names and group names. Euroflow substitutes temporary selection and
category references; database IDs, account names, balances, member identities,
and unrelated transactions are not sent. The configured model and API credential
are used only by the server.

Requests use the official Responses API with response storage disabled. This
does not replace the household's review of OpenAI's current account, privacy,
and retention terms. Do not include information in a prompt that you do not
want sent to the configured provider.

Model output is treated as untrusted. Categorization responses must match the
expected schema, refer only to this request's temporary references, and resolve
to categories in the same household. Proposals are saved with their model,
requesting member, reason, confidence and transaction version. A household
administrator must confirm each proposal; Euroflow takes the account lock and
atomically claims the proposal before rechecking the transaction version and
category through the audited ledger write path. Any household member may
dismiss a proposal, with an atomic status transition so acceptance and dismissal
cannot both win. Pending proposals and reviewed history are separately
paginated and remain inspectable when provider calls are off. Saving a category
rule is a second, separate administrator action after acceptance. Confirmation
is bound to the displayed matcher, category and transaction version. A rule matches either one
exact payee or one exact memo. It affects only later uncategorized manual
transactions, confirmed recurring occurrences, or bank imports. It never
changes earlier transactions. Existing explicit categories take precedence.

AI explanations are advisory and are not financial, tax, investment, credit or
legal advice. The assistant has no access to bank credentials, cannot sync a
bank, and has no direct write or tool interface to the ledger.

The provider boundary lives in `apps/api/src/ai/provider.ts`; all authorization,
context construction, response validation, proposal persistence and ledger
confirmation live in the API. A future provider must get a separately reviewed
adapter and explicit configuration surface.
