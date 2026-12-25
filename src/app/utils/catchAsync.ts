import type { RequestHandler } from "express";

function catch_async(
  fn: RequestHandler<Record<string, string>>,
): RequestHandler<Record<string, string>> {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch((err) => next(err));
  };
}

export default catch_async;
