import mongoose from "mongoose";

const connectDB = async () => {
    try {
        // MONGO_DB_NAME lets tests and benchmarks point a process at a separate database.
        const options = process.env.MONGO_DB_NAME ? { dbName: process.env.MONGO_DB_NAME } : {};
        await mongoose.connect(process.env.MONGO_URI, options);
        console.log("MongoDB connected");
    } catch (err) {
        console.error(err);
        process.exit(1);
    }
};

export default connectDB;