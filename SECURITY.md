# Security

Report vulnerabilities privately through [GitHub security advisories](https://github.com/AryaLabsHQ/lapel/security/advisories/new). If private reporting is unavailable, ask for a private contact in a GitHub issue without including vulnerability details.

Include the Lapel version, Bun version, target browser, operating system and a minimal reproduction with synthetic data. Explain which context ran the code, the expected boundary and what crossed it. Never attach real credentials, profiles, private URLs, raw traces or customer data.

We address security fixes in the latest 0.x release line. Test with the latest patch before reporting when possible.

## Trust boundaries

Treat extension definitions, tests, build scripts and custom runners as executable project code. Inspect unfamiliar projects in isolation without credentials. Offline browser verification controls browser network access within its documented scope. It does not sandbox the entire project.

Keep permissions narrow. Validate messages at both ends, restrict worker callers and check sender context before privileged operations. Treat the page and messages from the page as untrusted. Use new profiles, synthetic sites and disposable storage for tests. Screenshots can contain anything visible in the browser.
