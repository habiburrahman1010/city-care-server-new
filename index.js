require('dotenv').config();
const express = require('express');
const cors = require('cors');
const { MongoClient, ServerApiVersion, ObjectId } = require('mongodb');
const admin = require("firebase-admin");

const app = express();
app.use(cors());
app.use(express.json());

const port = process.env.PORT || 3000;

/* =========================
   Stripe Setup
========================= */
const stripeKey = process.env.STRIPE_PAYMENT;
if (!stripeKey) throw new Error("STRIPE_PAYMENT key is missing in .env");
const stripe = require('stripe')(stripeKey);

/* =========================
   Firebase Setup
========================= */
if (!process.env.FB_SERVICE) {
    throw new Error("FB_SERVICE missing in .env");
}

const decoded = Buffer.from(process.env.FB_SERVICE, 'base64').toString('utf8');
const serviceAccount = JSON.parse(decoded);

admin.initializeApp({
    credential: admin.credential.cert(serviceAccount)
});

/* =========================
   MongoDB Setup
========================= */
const uri = `mongodb+srv://${process.env.DB_USER}:${process.env.DB_PASS}@cluster0.xqjpkxx.mongodb.net/?retryWrites=true&w=majority`;

const client = new MongoClient(uri, {
    serverApi: {
        version: ServerApiVersion.v1,
        strict: true,
        deprecationErrors: true,
    }
});

// Global collections (important for middleware)
let usersCollection;
let issuesCollection;

/* =========================
   Auth Middlewares
========================= */
const verifyToken = async (req, res, next) => {
    const authHeader = req.headers.authorization;
    if (!authHeader) return res.status(401).send({ message: "unauthorized" });

    try {
        const token = authHeader.split(" ")[1];
        const decoded = await admin.auth().verifyIdToken(token);
        req.decoded_email = decoded.email;
        next();
    } catch (err) {
        return res.status(401).send({ message: "unauthorized" });
    }
};

const verifyAdmin = async (req, res, next) => {
    const user = await usersCollection.findOne({ email: req.decoded_email });
    if (user?.role !== 'admin') {
        return res.status(403).send({ message: "forbidden access" });
    }
    next();
};

const verifyStaff = async (req, res, next) => {
    const user = await usersCollection.findOne({ email: req.decoded_email });
    if (user?.role !== 'staff') {
        return res.status(403).send({ message: "forbidden access" });
    }
    next();
};

/* =========================
   Main Function
========================= */
async function run() {
    try {
        // await client.connect();
        console.log("MongoDB Connected");

        const db = client.db("city_care_db");
        usersCollection = db.collection("users");
        issuesCollection = db.collection("issues");

        /* =========================
           USERS
        ========================= */

        // Create user
        app.post('/users', async (req, res) => {
            const user = req.body;
            if (!user?.email) return res.status(400).send({ message: 'Email is required' });

            const existingUser = await usersCollection.findOne({ email: user.email });
            if (existingUser) return res.send({ message: 'user already exists', user: existingUser });

            const newUser = {
                email: user.email,
                displayName: user.displayName || '',
                photoURL: user.photoURL || '',
                role: 'citizen',
                isPremium: false,
                isBlocked: false,
                createdAt: new Date(),
            };
            const result = await usersCollection.insertOne(newUser);
            res.send({ insertedId: result.insertedId, user: newUser });
        });

        app.get('/users', async (req, res) => {
            const users = await usersCollection.find({ role: "citizen" }).toArray();
            res.send(users);
        });

        app.patch('/users/block/:id', verifyToken, verifyAdmin, async (req, res) => {
            const result = await usersCollection.updateOne(
                { _id: new ObjectId(req.params.id) },
                { $set: { isBlocked: req.body.isBlocked } }
            );
            res.send(result);
        });

        app.patch("/users/:email", verifyToken, async (req, res) => {
            try {

                if (!req.decoded_email) {
                    return res.status(401).send({ message: "unauthorized" });
                }


                const paramEmail = req.params.email.toLowerCase();
                const tokenEmail = req.decoded_email.toLowerCase();

                if (paramEmail !== tokenEmail) {
                    return res.status(403).send({ message: "forbidden access" });
                }

                const result = await usersCollection.findOneAndUpdate(
                    { email: paramEmail },
                    { $set: req.body },
                    { returnDocument: "after", upsert: true }
                );

                res.send(result.value);
            } catch (err) {
                console.error("PATCH /users error:", err);
                res.status(500).send({ message: "server error" });
            }
        });


        app.get('/users/:email', verifyToken, async (req, res) => {
            if (req.decoded_email !== req.params.email) return res.status(403).send({ message: "forbidden access" });

            const user = await usersCollection.findOne({ email: req.params.email });
            if (!user) return res.status(404).send({ message: 'User not found' });
            res.send(user);
        });

        // ---------------- Profile ----------------
        app.get('/profile/:email', verifyToken, async (req, res) => {
            if (req.decoded_email !== req.params.email) return res.status(403).send({ message: "Forbidden access" });

            const profile = await usersCollection.findOne({ email: req.params.email });
            if (!profile) return res.status(404).send({ message: "Profile not found" });
            res.send(profile);
        });

        app.patch('/profile/:email', verifyToken, async (req, res) => {
            if (req.decoded_email !== req.params.email) return res.status(403).send({ message: "Forbidden access" });

            const result = await usersCollection.findOneAndUpdate(
                { email: req.params.email },
                { $set: req.body },
                { returnDocument: "after" }
            );
            if (!result.value) return res.status(404).send({ message: "Profile not found" });
            res.send(result.value);
        });

        // ---------------- Issues ----------------
        app.get('/issues/all', verifyToken, async (req, res) => {
            const issues = await issuesCollection.find().toArray();
            res.send(issues);
        });
        app.get("/public/issues", async (req, res) => {
            try {
                const page = parseInt(req.query.page) || 1;
                const limit = parseInt(req.query.limit) || 6;

                const skip = (page - 1) * limit;

                const total = await issuesCollection.countDocuments();

                const issues = await issuesCollection
                    .find()
                    .sort({ upvotes: -1, createdAt: -1 })
                    .skip(skip)
                    .limit(limit)
                    .toArray();

                res.send({
                    total,
                    totalPages: Math.ceil(total / limit),
                    currentPage: page,
                    issues,
                });
            } catch (error) {
                res.status(500).send({ message: "Failed to fetch issues" });
            }
        });



        app.patch('/issues/upvote/:id', async (req, res) => {
            try {
                const { userEmail } = req.body;

                if (!userEmail) {
                    return res.status(401).send({ message: "Login required" });
                }

                if (!ObjectId.isValid(req.params.id)) {
                    return res.status(400).send({ message: "Invalid ID" });
                }

                const issue = await issuesCollection.findOne({ _id: new ObjectId(req.params.id) });
                if (!issue) return res.status(404).send({ message: "Issue not found" });

                if (issue.userEmail === userEmail) {
                    return res.status(400).send({ message: "You cannot upvote your own issue" });
                }

                if (issue.upvotedBy?.includes(userEmail)) {
                    return res.status(400).send({ message: "You already upvoted this issue" });
                }

                const result = await issuesCollection.findOneAndUpdate(
                    { _id: new ObjectId(req.params.id) },
                    {
                        $inc: { upvotes: 1 },
                        $push: { upvotedBy: userEmail },
                    },
                    { returnDocument: "after" }
                );

                res.send(result.value);
            } catch (err) {
                console.error(err);
                res.status(500).send({ message: err.message });
            }
        });


        app.post('/issues', async (req, res) => {
            const { userEmail } = req.body;
            if (!userEmail) return res.status(400).send({ message: 'userEmail is required' });

            const user = await usersCollection.findOne({ email: userEmail });
            if (!user) return res.status(404).send({ message: 'User not found' });

            const count = await issuesCollection.countDocuments({ userEmail });
            if (!user.isPremium && count >= 3) return res.status(403).send({ message: 'Free users can only report 3 issues' });

            const newIssue = {
                ...req.body,
                status: 'pending',
                priority: 'normal',
                upvotes: 0,
                upvotedBy: [],
                assignedStaff: null,
                createdAt: new Date(),
                timeline: [{ status: 'pending', message: 'Issue reported by citizen', updatedBy: 'Citizen', time: new Date() }]
            };

            const result = await issuesCollection.insertOne(newIssue);
            res.send(result);
        });

        app.get('/issues/:id', verifyToken, async (req, res) => {
            if (!ObjectId.isValid(req.params.id)) return res.status(400).send({ message: 'Invalid ID' });

            const issue = await issuesCollection.findOne({ _id: new ObjectId(req.params.id) });
            if (!issue) return res.status(404).send({ message: 'Issue not found' });
            res.send(issue);
        });

        app.patch('/issues/:email/:id', async (req, res) => {
            const result = await issuesCollection.findOneAndUpdate(
                { _id: new ObjectId(req.params.id), userEmail: req.params.email },
                { $set: req.body },
                { returnDocument: 'after' }
            );
            res.send(result.value);
        });

        app.get('/issues', verifyToken, async (req, res) => {
            if (!req.query.userEmail) return res.status(400).send({ message: 'Missing userEmail' });

            const issues = await issuesCollection.find({ userEmail: req.query.userEmail }).toArray();
            res.send(issues);
        });

        app.delete('/issues/:email/:id', async (req, res) => {
            if (!ObjectId.isValid(req.params.id)) return res.status(400).send({ message: 'Invalid ID format' });

            const result = await issuesCollection.deleteOne({ _id: new ObjectId(req.params.id), userEmail: req.params.email });
            if (result.deletedCount === 0) return res.status(404).send({ message: 'Issue not found or not authorized' });

            res.send({ deletedCount: result.deletedCount, message: 'Deleted successfully' });
        });

        // --------------------------------------
        // Get issues assigned to logged-in staff
        // Get issues assigned to logged-in staff by email
        //  app.get("/staff/issues/:email", async (req, res) => {
        //     const email = req.params.email;

        //     try {
        //         const issues = await issuesCollection
        //             .find({ "assignedStaff.email": email }) // match by email
        //             .sort({ boosted: -1, createdAt: -1 }) // boosted first
        //             .toArray();

        //         res.send(issues);
        //     } catch (err) {
        //         res.status(500).send({ message: err.message });
        //     }
        // });

        app.get("/staff/issues/:email", verifyToken, verifyStaff, async (req, res) => {
            const email = req.decoded_email; // get from token

            try {
                const issues = await issuesCollection
                    .find({ "assignedStaff.email": email })
                    .sort({ boosted: -1, createdAt: -1 })
                    .toArray();

                res.send(issues);
            } catch (err) {
                res.status(500).send({ message: err.message });
            }
        });


        app.patch("/staff/issues/status/:id", verifyToken, verifyStaff, async (req, res) => {
            const issueId = req.params.id;
            const staffEmail = req.decoded_email;

            const flow = {
                assigned: "in-progress",
                "in-progress": "working",
                working: "resolved",
                resolved: "closed",
            };

            try {
                const issue = await issuesCollection.findOne({
                    _id: new ObjectId(issueId),
                    "assignedStaff.email": staffEmail // security check
                });

                if (!issue) {
                    return res.status(404).send({ message: "Issue not found or not assigned to you" });
                }

                const nextStatus = flow[issue.status];
                if (!nextStatus) {
                    return res.status(400).send({ message: "Cannot change status" });
                }

                await issuesCollection.updateOne(
                    { _id: new ObjectId(issueId) },
                    {
                        $set: { status: nextStatus },
                        $push: {
                            timeline: {
                                status: nextStatus,
                                message: `Status changed to ${nextStatus}`,
                                updatedBy: staffEmail,
                                time: new Date(),
                            },
                        },
                    }
                );

                res.send({ success: true, newStatus: nextStatus });

            } catch (err) {
                res.status(500).send({ message: err.message });
            }
        });


        // -----------------------
        app.post('/issue/assign/:id', async (req, res) => {
            try {
                const { staffId } = req.body;
                const issueId = req.params.id;

                // Find the issue
                const issue = await issuesCollection.findOne({ _id: new ObjectId(issueId) });
                if (!issue) return res.status(404).json({ message: 'Issue not found' });
                if (issue.assignedStaff) return res.status(400).json({ message: 'Staff already assigned' });

                // Find the staff
                const staff = await usersCollection.findOne({ _id: new ObjectId(staffId) });
                if (!staff) return res.status(404).json({ message: 'Staff not found' });

                const staffInfo = { _id: staff._id, name: staff.name, email: staff.email };

                // Update both main status and timeline
                await issuesCollection.updateOne(
                    { _id: new ObjectId(issueId) },
                    {
                        $set: {
                            assignedStaff: staffInfo,
                            status: 'assigned',
                        },
                        $push: {
                            timeline: {
                                status: 'assigned', // <-- update timeline too
                                message: `Staff assigned: ${staff.name}`,
                                updatedBy: 'Admin',
                                time: new Date(),
                            },
                        },
                    }
                );

                res.json({ message: 'Staff assigned successfully', assignedStaff: staffInfo });
            } catch (err) {
                res.status(500).json({ message: err.message });
            }
        });



        // POST reject issue
        app.post('/issue/reject/:id', async (req, res) => {
            try {
                const issueId = req.params.id;

                if (!ObjectId.isValid(issueId)) {
                    return res.status(400).send({ message: "Invalid issue id" });
                }

                const issue = await issuesCollection.findOne({ _id: new ObjectId(issueId) });
                if (!issue) return res.status(404).send({ message: "Issue not found" });

                if (issue.status !== "pending") {
                    return res.status(400).send({ message: "Only pending issues can be rejected" });
                }

                await issuesCollection.updateOne(
                    { _id: new ObjectId(issueId) },
                    {
                        $set: { status: "rejected" },
                        $push: {
                            timeline: {
                                action: "Issue Rejected",
                                time: new Date(),
                            },
                        },
                    }
                );

                res.send({ success: true, message: "Issue rejected successfully" });
            } catch (err) {
                console.error(err);
                res.status(500).send({ message: err.message });
            }
        });






        // ---------------- Staff ----------------

        app.post('/staff', async (req, res) => {
            const { name, email, phone, photoURL, password } = req.body;
            const firebaseUser = await admin.auth().createUser({ email, password, displayName: name, photoURL: photoURL || '' });

            const newStaff = { firebaseUid: firebaseUser.uid, name, email, phone: phone || '', photoURL: photoURL || '', role: 'staff', createdAt: new Date() };
            const result = await usersCollection.insertOne(newStaff);
            res.send({ insertedId: result.insertedId, staff: newStaff });
        });

        app.get('/staff', async (req, res) => {
            const staffList = await usersCollection.find({ role: 'staff' }).toArray();
            res.send(staffList);
        });


        app.post('/staff', async (req, res) => {
            try {
                const { name, email, password, phone, photoURL } = req.body;

                if (!name || !email || !password) {
                    return res.status(400).send({ message: "Name, Email and Password required" });
                }

                // Create Firebase user
                const userRecord = await admin.auth().createUser({
                    email,
                    password,
                    displayName: name,
                    photoURL,
                });

                const staffUser = {
                    name,
                    email,
                    phone: phone || "",
                    photoURL: photoURL || "",
                    role: "staff",
                    firebaseUid: userRecord.uid,
                    createdAt: new Date(),
                };

                const result = await usersCollection.insertOne(staffUser);
                res.send({ insertedId: result.insertedId });
            } catch (error) {
                console.error(error);
                res.status(500).send({ message: "Failed to create staff" });
            }
        });


        app.delete('/staff/:id', async (req, res) => {
            try {
                const staff = await usersCollection.findOne({ _id: new ObjectId(req.params.id) });

                if (staff?.firebaseUid) {
                    await admin.auth().deleteUser(staff.firebaseUid);
                }

                const result = await usersCollection.deleteOne({ _id: new ObjectId(req.params.id) });
                res.send({ deletedCount: result.deletedCount });
            } catch (error) {
                console.error(error);
                res.status(500).send({ message: "Delete failed" });
            }
        });
        app.patch('/staff/:id', async (req, res) => {
            try {
                const { id } = req.params;

                const result = await usersCollection.updateOne(
                    { _id: new ObjectId(id) },
                    { $set: req.body }
                );

                if (result.matchedCount === 0) {
                    return res.status(404).send({ message: "Staff not found" });
                }

                res.send({ success: true });

            } catch (error) {
                console.error(error);
                res.status(500).send({ message: "Update failed" });
            }
        });






        // ---------------- Payments ----------------
        app.post('/premium-checkout-session', async (req, res) => {
            const { email } = req.body;
            if (!email) return res.status(400).send({ error: 'Email is required' });

            const session = await stripe.checkout.sessions.create({
                payment_method_types: ['card'],
                line_items: [{ price_data: { currency: 'usd', unit_amount: 1000 * 100, product_data: { name: 'Premium Subscription' } }, quantity: 1 }],
                mode: 'payment',
                customer_email: email,
                success_url: `${process.env.SITE_DOMAIN}/dashboard/payment-success?session_id={CHECKOUT_SESSION_ID}`,
                cancel_url: `${process.env.SITE_DOMAIN}/dashboard/payment-canceled`,
                metadata: { email }
            });

            res.send({ url: session.url });
        });

        app.patch('/premium-success', verifyToken, async (req, res) => {
            const { sessionId, email } = req.body;
            if (!sessionId || !email) return res.status(400).send({ message: 'sessionId and email required' });

            const session = await stripe.checkout.sessions.retrieve(sessionId);
            if (session.payment_status !== 'paid') return res.status(400).send({ message: 'Payment not completed' });

            const result = await usersCollection.updateOne({ email }, { $set: { isPremium: true, premiumAt: new Date() } });
            res.send({ success: true, result });
        });



        // --------------------------------------------
        // Create Boost Checkout Session
        // -----------------------------
        // Boost Issue Payment
        // -----------------------------
        app.post('/issues/boost-checkout-session', async (req, res) => {
            const { email, issueId } = req.body;
            if (!email || !issueId) return res.status(400).send({ error: 'Email and Issue ID required' });

            try {
                const session = await stripe.checkout.sessions.create({
                    payment_method_types: ['card'],
                    line_items: [
                        {
                            price_data: {
                                currency: 'bdt',
                                unit_amount: 10000,
                                product_data: {
                                    name: 'Boost Issue Priority',
                                    description: `Boost priority for issue ID: ${issueId}`
                                },
                            },
                            quantity: 1,
                        },
                    ],
                    mode: 'payment',
                    customer_email: email,
                    success_url: `${process.env.SITE_DOMAIN}/issues/boost-success?session_id={CHECKOUT_SESSION_ID}&issueId=${issueId}`,

                    cancel_url: `${process.env.SITE_DOMAIN}/issues/${issueId}?boost=cancel`,
                    metadata: { email, issueId },
                });

                res.send({ url: session.url });
            } catch (err) {
                console.error(err);
                res.status(500).send({ error: 'Failed to create boost checkout session' });
            }
        });

        // Mark boost success after Stripe redirect
        app.patch('/issues/boost-success', async (req, res) => {
            const { sessionId } = req.body;
            if (!sessionId) return res.status(400).send({ error: 'sessionId required' });

            try {
                const session = await stripe.checkout.sessions.retrieve(sessionId);

                if (session.payment_status !== 'paid') {
                    return res.status(400).send({ error: 'Payment not completed' });
                }

                const issueId = session.metadata.issueId;
                const email = session.metadata.email;

                const result = await issuesCollection.updateOne(
                    { _id: new ObjectId(issueId) },
                    {
                        $set: { priority: 'high', boosted: true },
                        $push: {
                            timeline: {
                                status: 'boosted',
                                message: 'Issue priority boosted by payment',
                                updatedBy: email,
                                time: new Date(),
                            },
                        },
                    }
                );

                res.send({ success: true, result });
            } catch (err) {
                console.error(err);
                res.status(500).send({ error: 'Failed to mark boost' });
            }
        });





        // console.log("MongoDB connected!");
    }

    finally {

    }

}



/* =========================
   Start Server
========================= */
run().then(() => {
    app.get('/', (req, res) => {
        res.send("City Care Server Running");
    });

    app.listen(port, () => {
        console.log(`Server running on port ${port}`);
    });
});
