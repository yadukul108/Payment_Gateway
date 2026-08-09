import Product from "../models/products.model.js";

/**
 * Fetch all products from database
 * @route GET /api/products
 */
export const getProducts = async (req, res) => {
  try {
    const products = await Product.find({}).sort({ name: 1 });
    return res.status(200).json({
      success: true,
      data: products,
    });
  } catch (error) {
    console.error("Error in getProducts controller:", error);
    return res.status(500).json({
      success: false,
      message: "Internal server error while fetching products",
    });
  }
};
