// Run with FEEDBACK_TEST_SOCKET pointing to a disposable local PostgreSQL socket directory.
require("ts-node/register/transpile-only");
const assert = require("node:assert/strict");
const { DataSource } = require("typeorm");
const { InfoTab } = require("../src/info-content/entities/info-tab.entity");
const { InfoBlock } = require("../src/info-content/entities/info-block.entity");
const {
  InfoContentService,
} = require("../src/info-content/info-content.service");
const host = process.env.FEEDBACK_TEST_SOCKET;
assert(host?.startsWith("/tmp/"));
const schema = "policy_test_" + process.pid;
const db = new DataSource({
  type: "postgres",
  host,
  username: process.env.USER,
  database: "postgres",
  entities: [InfoTab, InfoBlock],
  schema,
  extra: { options: "-c search_path=" + schema + ",public" },
});
async function run() {
  const { PolicyVisibilityDto } = require("../src/info-content/dto/policy-visibility.dto");
  const { ValidationPipe } = require("@nestjs/common");
  const pipe = new ValidationPipe({ transform: true, transformOptions: { enableImplicitConversion: true } });
  const body = { type: "body", metatype: PolicyVisibilityDto };
  await assert.rejects(pipe.transform({ target: "contact", visible: true }, body));
  await assert.rejects(pipe.transform({ target: "terms", visible: "false" }, body));
  assert.equal((await pipe.transform({ target: "all", visible: false }, body)).visible, false);
  console.log("PASS strict visibility validation");
  await db.initialize();
  await db.query("CREATE SCHEMA " + schema);
  try {
    await db.synchronize();
    await db.query('ALTER TABLE info_tabs DROP COLUMN "isVisible"');
    const migration = require("node:fs").readFileSync(
      __dirname + "/../migrations/20261226-info-tab-visibility.sql", "utf8",
    );
    await db.query(migration);
    await db.query(migration);
    const service = new InfoContentService(
      db.getRepository(InfoTab),
      db.getRepository(InfoBlock),
    );
    await service.onModuleInit();
    const initial = await service.getAll();
    const tab = initial.tabs.find((t) => t.key === "intellectual-property");
    assert.equal(initial.blocks.filter((b) => b.tabId === tab.id).length, 1);
    await service.updateBlock(
      initial.blocks.find((b) => b.tabId !== tab.id).id,
      { textEn: "Existing edits" },
    );
    await db.getRepository(InfoTab).delete(tab.id);
    await service.onModuleInit();
    assert(
      (await service.getAll()).blocks.some(
        (b) => b.textEn === "Existing edits",
      ),
    );
    console.log("PASS fresh and upgrade");
    const { tabs, blocks } = await service.getAll();
    const policy = tabs.find((t) => t.key === "intellectual-property");
    const article = blocks.find((b) => b.tabId === policy.id);
    await service.updateBlock(article.id, {
      textAr: "نص جديد",
      textEn: "Revised",
    });
    await assert.rejects(service.updateTab(policy.id, { key: "renamed" }));
    await assert.rejects(service.deleteTab(policy.id));
    await service.onModuleInit();
    const after = await service.getAll();
    const updated = after.blocks.filter((b) => b.tabId === policy.id);
    assert.equal(updated.length, 1);
    assert.equal(updated[0].textAr, "نص جديد");
    assert.equal(updated[0].textEn, "Revised");
    console.log("PASS edits survive startup and policy URL stays stable");

    const terms = after.tabs.find(t => t.key === "terms");
    await assert.rejects(service.deleteTab(terms.id));
    await assert.rejects(service.updateTab(terms.id, { key: "other" }));
    const duplicate = await service.createBlock({
      tabId: terms.id, labelAr: "حقوق الملكية الفكرية", labelEn: "Intellectual property",
      textAr: "قديم", textEn: "Legacy",
    });
    const copy = await service.createBlock({
      tabId: terms.id, labelAr: "", labelEn: "", textAr: "نص جديد", textEn: "Revised",
    });
    const visible = await service.getPublished();
    assert(!visible.blocks.some(b => b.id === copy.id));
    assert(!visible.blocks.some(b => b.id === duplicate.id));
    assert(!visible.tabs.some(t => ["terms_short", "contact", "permits"].includes(t.key)));
    assert((await service.getAll()).blocks.some(b => b.id === duplicate.id));
    await service.setVisibility({ target: "terms", visible: false });
    await service.onModuleInit();
    const hidden = await service.getPublished();
    assert.deepEqual(hidden.tabs.map(t => t.key), ["intellectual-property"]);
    assert.deepEqual(hidden.blocks.map(b => b.id), [article.id]);
    await service.setVisibility({ target: "all", visible: false });
    assert.deepEqual(await service.getPublished(), { tabs: [], blocks: [] });
    await service.setVisibility({ target: "all", visible: true });
    assert((await service.getPublished()).tabs.some(t => t.key === "privacy"));
    await service.setVisibility({ target: "intellectual-property", visible: false });
    const noIp = await service.getPublished();
    assert(!noIp.blocks.some(b => b.id === article.id || b.id === copy.id));
    assert(noIp.tabs.some(t => t.key === "terms"));
    await service.setVisibility({ target: "intellectual-property", visible: true });
    console.log("PASS visibility and legacy content retention");
    for (const block of (await service.getAll()).blocks) await service.deleteBlock(block.id);
    await service.onModuleInit();
    assert.deepEqual(await service.getPublished(), { tabs: [], blocks: [] });
    assert.equal((await service.getAll()).blocks.length, 0);
    console.log("PASS deleting the final articles survives restart");
  } finally {
    await db.query("DROP SCHEMA " + schema + " CASCADE");
    await db.destroy();
  }
}
run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
