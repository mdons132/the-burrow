# Connect Apple Calendar

The wall can use one of your Apple calendars as the family calendar, in both directions:

- Events you add, change or delete on an iPhone, iPad or Mac show up on the wall within about 5 minutes.
- Events you add on the wall go to Apple straight away and appear on every device that shares that calendar.

A shared iCloud calendar, such as the one Family Sharing makes, is a good choice, because everyone in the family already sees it.

## 1. Make an app-specific password

This is a separate password for the wall alone. You can cancel it at any time without changing your own. Your Apple Account needs two-factor authentication turned on.

1. On any computer or phone, go to <https://account.apple.com> and sign in.
2. Open **Sign-In and Security**, then **App-Specific Passwords**.
3. Choose **Generate an app-specific password** and name it `Burrow wall`.
4. Apple shows a password like `abcd-efgh-ijkl-mnop`. Keep that page open for the next step.

Type this password only into the computer that runs The Burrow. Don't put it in a chat, an email or a file on GitHub.

## 2. Connect it

On the computer that runs The Burrow, open a terminal in the `the-burrow` folder and run:

```bash
bun run apple-calendar
```

It asks for your Apple Account email and the app-specific password, lists your calendars, and asks which one goes on the wall. It then offers to add a test event and remove it again, which checks both directions. Say yes to that.

Your answers are saved in a file called `.env` in that folder. Git ignores that file, so it is not uploaded to GitHub.

Restart The Burrow. The sample events are replaced by yours.

## 3. Let the wall add events

Adding from the wall is off until a parent turns it on:

1. Open The Burrow in a browser and sign in as a parent.
2. Go to `/wall-settings` and find **Adding events at the wall**.
3. Press **Check now**. It should say **Ready**.
4. Press **Turn it on**.

On the wall, tap **THE DAY**, then **Add event**. Each person uses their family PIN.

## Good to know

- **What the password can reach.** Apple does not offer a calendar-only password. An app-specific password also works for iCloud mail and contacts. The Burrow only talks to the calendar service, but look after the computer it runs on.
- **To disconnect,** remove the password at account.apple.com, then delete the three `BURROW_CAL_APPLE_` lines from `.env` and restart.
- **If you change your main Apple password,** Apple cancels every app-specific password. Make a new one and repeat step 2.
- **The wall changes only events it added.** Everything else is read, never altered. It also leaves an event alone once someone makes it repeat or invites guests to it on a phone.
- **One calendar at a time.** The wall shows 30 days back and 60 days ahead.
- **Events added on the wall before you connect** stay on the wall and are not copied to Apple.
- **Docker:** run step 2 on the host, where the repository and Bun are, then run `docker compose up -d` so the container picks up `.env`.

## If something is wrong

A parent can open the calendar settings in The Burrow to see the last error. The usual ones:

| It says | Do this |
|---|---|
| Apple refused the Apple Account address or the app-specific password | Make a new app-specific password and repeat step 2. |
| names no calendar on this Apple Account | The calendar was deleted or unshared. Repeat step 2 and choose another. |
| view only | Ask the calendar's owner to allow editing, or choose another calendar. |
| could not reach Apple, or Apple is busy | Nothing to do. The wall tries again by itself. |
