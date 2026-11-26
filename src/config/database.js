'use strict';

const mongoose = require('mongoose');

const connectDB = async () => {
  try {
    const conn = await mongoose.connect(process.env.MONGO_URI, {
      // Modern Mongoose doesn't need deprecated options
    });
    if (process.env.NODE_ENV === 'production' && !['ReplicaSetWithPrimary', 'Sharded'].includes(conn.connection.client.topology.description.type)) throw new Error('Replica-set transactions are required in production.');
    console.log('MongoDB connected.');
  } catch (error) {
    console.error('MongoDB connection failed.', { name: error.name });
    process.exit(1);
  }
};

mongoose.connection.on('disconnected', () => {
  console.warn('⚠️  MongoDB disconnected');
});

mongoose.connection.on('reconnected', () => {
  console.log('✅ MongoDB reconnected');
});

module.exports = connectDB;
