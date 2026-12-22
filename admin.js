console.log(
  require("jsonwebtoken").sign(
    { role: "admin", sub: "ops" },
    process.env.JWT_SECRET,
    { expiresIn: "15m" },
  ),
);
