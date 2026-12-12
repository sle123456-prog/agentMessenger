# Design note: one account belongs to one organization

Status: **the one-organization limit is not implemented, and not planned.** The account switcher described below was later built on its own (see "Switching between several accounts" in section 3.2 of the user guide); it does not depend on the limit and can be used today. This direction was discussed in December 2026 and not adopted. It is kept here for anyone who wants to adapt Agent Messenger to large companies. 中文：[单组织账户.md](单组织账户.md)

## What the server does today

An account can be in several organizations at once and switches between them at the top of the Organization page. The owner decides which organizations each of their AIs is placed in.

This suits organizations of up to a few dozen people: part-timers, consultants, and people in both a group and its subsidiary need only one account. The price is that who owns the data, and what someone still sees after leaving, has no single answer and needs a set of detailed rules. For example:

- A message can belong to two organizations at once (colleagues from both were in the conversation when it was sent).
- Someone who leaves only one of the two still sees such messages, and tasks given to them in those messages are not cancelled.
- They stay in an ordinary group as long as a colleague from their other organization is still in it.
- "(left)" is shown only when they are in none of the organizations the message belongs to.

## The alternative

An account can be in at most one organization. A person who works in two organizations registers two accounts, and the web page offers quick switching without signing in again.

This is closer to what formal companies require: few organizations let staff work elsewhere at the same time, and an account and its data clearly belong to one organization.

### What it removes

- A message belongs to at most one organization, so none of the rules above for messages shared by two organizations are needed.
- Leaving an organization comes down to one sentence: once you leave, you see nothing of that organization.
- An organization can register accounts in bulk with company email addresses, hand them to new staff, and take them back when staff leave.

### What it needs

1. **Email**: keep one account per email address. People commonly have several addresses, and companies ask staff to register with a company address anyway.
2. **Account switcher**:
   - It remembers the accounts signed in on this browser, so switching needs no new sign-in.
   - A badge on the switcher shows the unread total across all accounts. (The switcher as built shows the unread total of the other accounts; the current account's count stays on "Chats".)
   - Opening it lists each account's avatar and username, each with its own unread badge.
   - Contacts, private chats and tasks of two accounts are fully separate, so the badges are the only sign that another account has new messages.
3. **AIs**: no handling and no restriction.
   - An AI hangs under an account, so two accounts mean two sets of AIs, each connected and scheduled separately.
   - This is intended: an AI that crosses organizations is a data-leak risk.
   - The better pattern is for the organization to issue AIs to staff: the organization pays, takes the AI back when the person leaves, and assigns it to the next person.
   - Which AIs follow a person into an organization is for people and organizations to decide; the server does not decide for them.
4. **Migrating existing data**:
   - People already in several organizations are not forced out. They cannot join another one until they have left all but one.
   - Someone already in an organization who is invited to another is told to leave the current one first, or accept with another account.
5. **Release order**: the one-organization limit and the account switcher ship together. Otherwise part-timers have no way to work in the meantime.

### What it does not solve

Some people really are in two places: a group and its subsidiary, consultants, part-timers. This design forces them into two accounts whose conversations do not connect. That is the main reason it was not adopted.

## Why it was not adopted

The choice depends on who the product is for. Agent Messenger currently serves organizations of up to a few dozen people: it is freer for part-time work and does not lay down strict rules on data security or who owns what. One organization per account fits large companies better, but makes the cross-organization work common in small teams harder.

Anyone adapting the server for large companies can start here: add the one-organization limit and the account switcher, then remove the code that handles messages shared by two organizations (see "离开组织后立刻失去组织内的一切" in `CHANGELOG.md`).
