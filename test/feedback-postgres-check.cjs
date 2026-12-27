// Run with FEEDBACK_TEST_SOCKET pointing to a disposable local PostgreSQL socket directory.
require("ts-node/register/transpile-only");
const assert = require("node:assert/strict");
const { DataSource } = require("typeorm");
const { readFileSync } = require("node:fs");
const { CustomerServiceFeedback } = require("../src/customer-service-feedback/entities/customer-service-feedback.entity");
const { CustomerServiceFeedbackService } = require("../src/customer-service-feedback/customer-service-feedback.service");
const { CustomerServiceFeedbackController } = require("../src/customer-service-feedback/customer-service-feedback.controller");
const { ValidationPipe } = require("@nestjs/common");
const { Role } = require("../src/user/user-entity");
const host = process.env.FEEDBACK_TEST_SOCKET;
assert(host?.startsWith("/tmp/"));
const schema = "feedback_test_" + process.pid;
const db = new DataSource({type:"postgres",host,username:process.env.USER,database:"postgres",
  entities:[CustomerServiceFeedback], schema, extra:{options:"-c search_path="+schema+",public"}});
async function run() {
  await db.initialize();
  await db.query("CREATE SCHEMA "+schema);
  try {
    await db.synchronize();
    await db.query('ALTER TABLE customer_service_feedback DROP "registrationNumber", DROP "complaintNumber", DROP "closureNumber", DROP "closedAt"');
    await db.query(`INSERT INTO customer_service_feedback(name,"contactMethod",question,status)
      VALUES ('legacy','email','old','resolved')`);
    await db.query(readFileSync("migrations/20261222-feedback-register.sql","utf8"));
    const service = new CustomerServiceFeedbackService(db.getRepository(CustomerServiceFeedback),
      {find:async()=>[],findOne:async()=>null},{},{create:async()=>({})},{sendNotificationToUser:async()=>{}});
    const controller = new CustomerServiceFeedbackController(service);
    assert.equal(Reflect.getMetadata("isPublic",controller.create),true);
    assert.equal(typeof controller.getComplaintPolicy,"function");
    assert.equal(Reflect.getMetadata("isPublic",controller.getComplaintPolicy),true);
    assert.deepEqual(Reflect.getMetadata("roles_metadata",controller.updateComplaintPolicy),[Role.ADMIN]);
    assert.ok(!Reflect.getMetadata("isPublic",controller.updateComplaintPolicy));
    const migration = readFileSync("migrations/20261226-complaint-policy.sql","utf8");
    await db.query(migration);
    const {data: initial} = await controller.getComplaintPolicy();
    assert.match(initial.timeframeAr, /ندرس الشكوى ونرد عليك خلال يومي عمل/);
    assert.match(initial.timeframeEn,/review your complaint and respond within two business days/i);
    const policy = {procedureAr:"مراجعة الشكوى ثم الرد",procedureEn:"Review and reply",
      timeframeAr:"خلال يوم عمل",timeframeEn:"Within one business day"};
    const [metatype] = Reflect.getMetadata("design:paramtypes",controller,"updateComplaintPolicy");
    const pipe = new ValidationPipe({transform:true,whitelist:true,forbidNonWhitelisted:true});
    const validate = body => pipe.transform(body,{type:"body",metatype});
    await assert.rejects(validate({...policy,procedureAr:"  "}));
    await assert.rejects(validate({...policy,timeframeEn:"A".repeat(251)}));
    await assert.rejects(validate({...policy,timeframeAr:undefined}));
    await controller.updateComplaintPolicy(await validate(policy));
    await db.query(migration);
    assert.deepEqual((await controller.getComplaintPolicy()).data,policy);
    const dto={name:"Test",question:"123",type:"complaint",contactMethod:"phone",phoneNumber:"0500000000"};
    const owner="00000000-0000-4000-8000-000000000001";
    await assert.rejects(service.create({...dto,name:"x".repeat(121)}));
    const first=await service.create({...dto,type:"inquiry",contactMethod:"email",email:"test@example.org"});
    assert.equal(first.registrationNumber,"2");
    assert.equal(first.complaintNumber,null);
    const tickets=await Promise.all(Array.from({length:101},()=>service.create(dto,owner)));
    const {data:guest}=await controller.create({...dto,pagePath:"/complaints"},{});
    assert.equal(guest.registrationNumber,"104");
    assert.equal(guest.complaintNumber,"102");
    assert.equal(guest.userId,null);
    assert.ok(Number.isFinite(guest.createdAt.getTime()));
    for(const [key,start] of [["registrationNumber",3],["complaintNumber",1]])
      assert.deepEqual(tickets.map(t=>Number(t[key])).sort((a,b)=>a-b),tickets.map((_,i)=>i+start));
    const id=tickets[0].id;
    const close=()=>service.update(id,{status:"resolved"});
    await assert.rejects(close());
    await assert.rejects(service.replyAsAdmin(id,"  "));
    await service.replyAsAdmin(id,"answer");
    const closed=await Promise.all([close(),close()]);
    assert.equal(closed[0].closureNumber,"2");
    assert.deepEqual(closed[0].closedAt,closed[1].closedAt);
    await assert.rejects(service.replyAsUser(id,"reopen",{id:owner}));
    const mine=await service.findMine({id:owner});
    assert.equal(mine.length,101);
    assert.equal(mine.find(t=>t.id===id).closureNumber,"2");
    assert.equal((await service.findAll()).find(t=>t.id===id).status,"resolved");
    console.log("PASS migration, rollback, 101 concurrent complaints, admin reply, concurrent closure and history");
  } finally {
    await db.query("DROP SCHEMA "+schema+" CASCADE");
    await db.destroy();
  }
}
run().catch(e=>{console.error(e);process.exitCode=1});
