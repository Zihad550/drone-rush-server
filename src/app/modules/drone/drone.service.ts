import crypto from "node:crypto";
import status from "http-status";
import type { PipelineStage, QueryFilter } from "mongoose";
import AppError from "../../errors/AppError";
import { send_image_to_cloudinary } from "../../utils/sendImageToCloudinary";
import { use_object_id } from "../../utils/useObjectId";
import Cart from "../cart/cart.model";
import Wishlist from "../wishlist/wishlist.model";
import type IDrone from "./drone.interface";
import Drone from "./drone.model";

async function getDronesFromDB(
  query: Record<string, unknown>,
  userId?: string,
) {
  // Parse comma-separated strings into arrays
  if (typeof query.category === "string") {
    query.category = query.category.split(",");
  }
  if (typeof query.brand === "string") {
    query.brand = query.brand.split(",");
  }
  // Handle price filtering
  if (query.minPrice || query.maxPrice) {
    const priceFilter: any = {};
    if (query.minPrice) priceFilter.$gte = Number(query.minPrice);
    if (query.maxPrice) priceFilter.$lte = Number(query.maxPrice);
    query.price = priceFilter;
    delete query.minPrice;
    delete query.maxPrice;
  }

  const {
    searchTerm,
    category,
    brand,
    price,
    sort = "-quantity",
    limit = 10,
    page = 1,
    fields,
  } = query;

  const skip = (Number(page) - 1) * Number(limit);

  let pipeline: PipelineStage[] = [];
  let isAggregate = false;

  if (searchTerm) {
    isAggregate = true;
    pipeline = [
      {
        $lookup: {
          from: "brands",
          localField: "brand",
          foreignField: "_id",
          as: "brand",
        },
      },
      {
        $lookup: {
          from: "categories",
          localField: "category",
          foreignField: "_id",
          as: "category",
        },
      },
      {
        $lookup: {
          from: "reviews",
          localField: "reviews",
          foreignField: "_id",
          as: "reviews",
        },
      },
      {
        $unwind: { path: "$brand", preserveNullAndEmptyArrays: true },
      },
      {
        $unwind: { path: "$category", preserveNullAndEmptyArrays: true },
      },
      {
        $match: {
          $or: [
            { name: { $regex: searchTerm, $options: "i" } },
            { "brand.name": { $regex: searchTerm, $options: "i" } },
            { "category.name": { $regex: searchTerm, $options: "i" } },
          ],
        },
      },
    ];
  }

  // Apply filters
  // biome-ignore lint/suspicious/noExplicitAny: can filte on any field
  const matchFilter: Record<string, QueryFilter<any>> = {};
  if (category && Array.isArray(category)) {
    matchFilter.category = { $in: category };
  }
  if (brand && Array.isArray(brand)) {
    matchFilter.brand = { $in: brand };
  }
  if (price) {
    matchFilter.price = price;
  }

  if (Object.keys(matchFilter).length > 0) {
    pipeline.push({ $match: matchFilter });
  }

  // Sorting
  const sortObj: Record<string, 1 | -1> = {};
  const sortFields = (sort as string).split(",");
  sortFields.forEach((field) => {
    if (field.startsWith("-")) {
      sortObj[field.slice(1)] = -1;
    } else {
      sortObj[field] = 1;
    }
  });
  // Ensure stable sorting
  if (!sortObj._id) {
    sortObj._id = -1;
  }
  pipeline.push({ $sort: sortObj });

  // Pagination
  pipeline.push({ $skip: skip });
  pipeline.push({ $limit: Number(limit) });

  // Fields
  if (fields) {
    const fieldObj: Record<string, number> = { __v: 0 };
    const fieldList = (fields as string).split(",");
    fieldList.forEach((field) => {
      if (field.startsWith("-")) {
        fieldObj[field.slice(1)] = 0;
      } else {
        fieldObj[field] = 1;
      }
    });
    pipeline.push({ $project: fieldObj });
  }

  let data: IDrone[];
  let total: number;

  if (isAggregate) {
    data = await Drone.aggregate(pipeline);

    // Count total
    const countPipeline = [...pipeline.slice(0, -2)]; // Remove skip and limit
    countPipeline.push({ $count: "total" });
    const countResult = await Drone.aggregate(countPipeline);
    total = countResult[0]?.total || 0;
  } else {
    let mongooseQuery = Drone.find(matchFilter)
      .sort(sortObj)
      .skip(skip)
      .limit(Number(limit));

    if (fields) {
      const selectFields = (fields as string).split(",").join(" ");
      mongooseQuery = mongooseQuery.select(selectFields);
    }

    mongooseQuery = mongooseQuery
      .populate("brand")
      .populate("category")
      .populate("reviews");
    data = await mongooseQuery;

    total = await Drone.countDocuments(matchFilter);
  }

  const total_page = Math.ceil(total / Number(limit));

  const meta = {
    total,
    page: Number(page),
    limit: Number(limit),
    total_page,
  };

  // Add wishlist status if user is authenticated
  if (userId) {
    try {
      const wishlistItems = await Wishlist.find({
        user: use_object_id(userId),
      }).select("drone");
      const wishlistDroneIds = wishlistItems.map((item) =>
        item.drone.toString(),
      );

      data.forEach((drone) => {
        drone.isInWishlist = wishlistDroneIds.includes(drone._id.toString());
      });
    } catch (_error) {
      // Invalid userId, skip wishlist
      console.warn("Invalid userId for wishlist:", userId);
    }
  }

  return {
    data,
    meta,
  };
}

async function getDroneByIdFromDB(id: string, userId?: string) {
  const drone = await Drone.findOne({ _id: id })
    .populate("brand")
    .populate("category")
    .populate({
      path: "reviews",
      populate: {
        path: "user",
        select: "name",
      },
    });

  if (!drone) throw new AppError(status.NOT_FOUND, "Drone not found!");

  // Add wishlist status if user is authenticated
  if (userId && drone) {
    try {
      const wishlistItem = await Wishlist.findOne({
        user: use_object_id(userId),
        drone: id,
      });
      const cartItem = await Cart.findOne({
        user: use_object_id(userId),
        drone: id,
      });
      drone.isInWishlist = !!wishlistItem;
      drone.isInCart = !!cartItem;
    } catch (_error) {
      // Invalid userId, skip
      console.warn("Invalid userId for drone details:", userId);
    }
  }

  return drone;
}

// biome-ignore lint/suspicious/noExplicitAny: file type from frontend
async function createDroneIntoDB(payload: IDrone, file: any) {
  if (file) {
    const imageName = `${payload.name}-${crypto.randomUUID()}`;
    const path = file?.path;
    // send image to cloudinary
    const { secure_url } = await send_image_to_cloudinary(imageName, path);
    if (typeof secure_url === "string") payload.img = secure_url;
  }
  return await Drone.create(payload);
}

async function updateDroneByIdFromDB(
  id: string,
  payload: Partial<IDrone>,
  // biome-ignore lint/suspicious/noExplicitAny: file type from frontend
  file: any,
) {
  if (file) {
    const imageName = `${id}-${crypto.randomUUID()}`;
    const path = file?.path;
    // send image to cloudinary
    const { secure_url } = await send_image_to_cloudinary(imageName, path);
    if (typeof secure_url === "string") payload.img = secure_url;
  } else {
    // Remove img from payload to avoid overwriting with undefined
    delete payload.img;
  }

  const data = await Drone.findOneAndUpdate({ _id: id }, payload, {
    returnDocument: "after",
  });
  if (!data) throw new AppError(status.NOT_FOUND, "Drone not found!");
  return data;
}

async function deleteDroneByIdFromDB(id: string) {
  const data = await Drone.findOneAndDelete({ _id: id });
  if (!data) throw new AppError(status.NOT_FOUND, "Drone not found!");
  return data;
}

export const DroneServices = {
  getDronesFromDB,
  getDroneByIdFromDB,
  createDroneIntoDB,
  updateDroneByIdFromDB,
  deleteDroneByIdFromDB,
};
